import { HttpException } from '@nestjs/common';
import type { Knex } from 'knex';

import { audit } from './ses-common';

const APP = 'app';

/* BR-SES-11 — HTTP 423 Locked. */
export const SES_PERIOD_LOCKED_STATUS = 423;

export interface LockingPeriod {
  id: string;
  name: string;
  start_date: string;
  end_date: string;
  branch_id: string | null;
}

export interface PeriodAttempt {
  entity: string;
  clientGeneratedId?: string | null;
  payload?: unknown;
}

/*
 * The closed operating period that covers (branch, date), if any. A period
 * with branch_id NULL covers every branch; a reopened period does not lock.
 */
export async function findLockingPeriod(
  db: Knex | Knex.Transaction,
  branchId: string,
  businessDate: string,
): Promise<LockingPeriod | undefined> {
  const row = await db('ses_periods')
    .withSchema(APP)
    .where({ status: 'closed' })
    .where('start_date', '<=', businessDate)
    .where('end_date', '>=', businessDate)
    .where((builder) => {
      void builder.whereNull('branch_id').orWhere('branch_id', branchId);
    })
    .select<LockingPeriod[]>(
      'id',
      'name',
      'start_date',
      'end_date',
      'branch_id',
    )
    .first();

  return row;
}

/*
 * FR-SES-012 — refuses any SES write dated inside a closed period.
 * logDb must be a connection OUTSIDE the transaction: the refusal is
 * written to the audit trail (and, for an offline sync, to the
 * ses_sync_locked_exceptions memo) even though the transaction rolls back.
 */
export async function assertPeriodOpen(
  logDb: Knex,
  db: Knex | Knex.Transaction,
  input: {
    branchId: string;
    businessDate: string;
    actorUserId: string | null;
    attempt: PeriodAttempt;
  },
): Promise<void> {
  const period = await findLockingPeriod(
    db,
    input.branchId,
    input.businessDate,
  );

  if (!period) return;

  try {
    await audit(logDb, {
      branchId: input.branchId,
      entityType: 'period',
      entityId: period.id,
      eventType: 'ses.period.write_blocked',
      details: {
        entity: input.attempt.entity,
        business_date: input.businessDate,
        period_name: period.name,
      },
      actorUserId: input.actorUserId,
    });

    if (input.attempt.clientGeneratedId) {
      await logDb('ses_sync_locked_exceptions')
        .withSchema(APP)
        .insert({
          branch_id: input.branchId,
          period_id: period.id,
          attempted_entity: input.attempt.entity,
          client_generated_id: input.attempt.clientGeneratedId,
          business_date: input.businessDate,
          attempted_payload: JSON.stringify(input.attempt.payload ?? null),
          attempted_by: input.actorUserId,
        });
    }
  } catch {
    /* the refusal below matters more than its log line */
  }

  throw new HttpException(
    {
      code: 'SES_PERIOD_LOCKED',
      message: `This operating period is closed (${period.name}). Contact the accountant.`,
      period: {
        id: period.id,
        name: period.name,
        start_date: period.start_date,
        end_date: period.end_date,
      },
    },
    SES_PERIOD_LOCKED_STATUS,
  );
}

/*
 * Same check for a record that belongs to a cash session (its date is the
 * business date of the session's work period).
 */
export async function assertPeriodOpenForSession(
  logDb: Knex,
  db: Knex | Knex.Transaction,
  sessionId: string,
  actorUserId: string | null,
  attempt: PeriodAttempt,
): Promise<void> {
  const row = await db('ses_cash_sessions as c')
    .withSchema(APP)
    .join('ses_shifts as s', 's.id', 'c.shift_id')
    .where('c.id', sessionId)
    .select<{ branch_id: string; business_date: string }[]>(
      's.branch_id',
      's.business_date',
    )
    .first();

  if (!row) return;

  await assertPeriodOpen(logDb, db, {
    branchId: row.branch_id,
    businessDate: row.business_date,
    actorUserId,
    attempt,
  });
}
