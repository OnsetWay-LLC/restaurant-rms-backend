import type { Knex } from 'knex';

const APP = 'app';

export interface UnclosedBranch {
  branch_id: string;
  code: string;
  name: string;
}

export interface ClosedBranchBook {
  branch_id: string;
  closure_id: string;
}

/*
 * Z2_FIN / BR-ORG-13 - small DB helpers for the hierarchical period close.
 * The rules (order, permissions, adjustments) live in the organization
 * module (PeriodClosureService); fiscal only needs three questions:
 *  - is a posting book closed for the period (blocks the posting),
 *  - which branches still have to close before the group may close,
 *  - mark the head-office row when the company-wide period is closed or
 *    reopened through the existing /accounting/periods endpoints.
 */
export async function closedBooksOf(
  trx: Knex.Transaction,
  periodId: string,
  bookIds: string[],
): Promise<ClosedBranchBook[]> {
  if (bookIds.length === 0) return [];

  const rows = await trx('org_period_closures')
    .withSchema(APP)
    .select<{ id: string; branch_id: string }[]>('id', 'branch_id')
    .where({ period_id: periodId, status: 'closed' })
    .whereIn('branch_id', bookIds);

  return rows.map((row) => ({ branch_id: row.branch_id, closure_id: row.id }));
}

export async function hierarchicalCloseEnforced(
  trx: Knex.Transaction,
): Promise<boolean> {
  const row = await trx('org_settings')
    .withSchema(APP)
    .where({ id: 1 })
    .first<{ hierarchical_close_enforced: boolean } | undefined>(
      'hierarchical_close_enforced',
    );

  return row ? row.hierarchical_close_enforced : false;
}

/* every active branch except the head office (the group level) that is not closed yet */
export async function unclosedBranches(
  trx: Knex.Transaction,
  periodId: string,
): Promise<UnclosedBranch[]> {
  const result = await trx.raw<{ rows: UnclosedBranch[] }>(
    `SELECT b.id AS branch_id, b.code, b.name
       FROM ${APP}.branches b
      WHERE b.archived_at IS NULL
        AND b.is_head_office = false
        AND NOT EXISTS (
              SELECT 1 FROM ${APP}.org_period_closures c
               WHERE c.period_id = ? AND c.branch_id = b.id AND c.status = 'closed')
      ORDER BY b.code`,
    [periodId],
  );

  return result.rows;
}

/* the group row: the head-office branch of the company */
export async function markHeadOffice(
  trx: Knex.Transaction,
  periodId: string,
  status: 'closed' | 'reopened',
  userId: string,
  reason?: string,
): Promise<void> {
  const head = await trx('branches')
    .withSchema(APP)
    .where({ is_head_office: true })
    .whereNull('archived_at')
    .first<{ id: string } | undefined>('id');

  if (!head) return;

  await trx('org_period_closures')
    .withSchema(APP)
    .insert({ period_id: periodId, branch_id: head.id })
    .onConflict(['period_id', 'branch_id'])
    .ignore();

  if (status === 'closed') {
    await trx('org_period_closures')
      .withSchema(APP)
      .where({ period_id: periodId, branch_id: head.id })
      .update({ status: 'closed', closed_at: trx.fn.now(), closed_by: userId });

    return;
  }

  await trx('org_period_closures')
    .withSchema(APP)
    .where({ period_id: periodId, branch_id: head.id })
    .update({
      status: 'reopened',
      reopened_at: trx.fn.now(),
      reopened_by: userId,
      reopen_reason: reason ?? null,
      reopen_count: trx.raw('reopen_count + 1'),
      window_no: trx.raw('window_no + 1'),
    });
}
