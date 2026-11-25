import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import { pgUuidArray } from '../n7/n7.common';

import type {
  CostCenter,
  CostCenterDefault,
  CostCenterLineRow,
  LineTag,
} from './cost-centers.types';

const APP = 'app';

export interface ReportSqlRow {
  cost_center_id: string | null;
  account_id: string;
  account_code: string;
  account_name: string;
  account_type: 'revenue' | 'expense';
  revenue: string;
  expense: string;
  lines_count: string;
}

export interface EntryHeadRow {
  id: string;
  entry_number: string;
  status: string;
  book_branch_id: string;
  period_status: string | null;
}

interface CountRow {
  total: string;
}

@Injectable()
export class CostCentersRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  connection(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.connection().transaction(handler);
  }

  private db(trx?: Knex): Knex {
    return trx ?? this.connection();
  }

  /* ---------------------------- cost centres ---------------------------- */

  async list(status?: string, branchId?: string): Promise<CostCenter[]> {
    const query = this.connection()('acc_cost_centers')
      .withSchema(APP)
      .select<CostCenter[]>('*')
      .orderBy('code');

    if (status) {
      void query.where({ status });
    }

    if (branchId) {
      void query.where((builder) => {
        void builder.where({ branch_id: branchId }).orWhereNull('branch_id');
      });
    }

    return await query;
  }

  async find(id: string, trx?: Knex): Promise<CostCenter | undefined> {
    return await this.db(trx)('acc_cost_centers')
      .withSchema(APP)
      .where({ id })
      .first<CostCenter | undefined>();
  }

  async findByCode(code: string): Promise<CostCenter | undefined> {
    const result: { rows: CostCenter[] } = await this.connection().raw(
      `SELECT * FROM ${APP}.acc_cost_centers WHERE lower(code) = lower(?) LIMIT 1`,
      [code],
    );

    return result.rows[0];
  }

  async insert(data: Record<string, unknown>): Promise<CostCenter> {
    const [row] = await this.connection()('acc_cost_centers')
      .withSchema(APP)
      .insert(data)
      .returning<CostCenter[]>('*');

    if (!row) {
      throw new Error('Failed to create the cost centre.');
    }

    return row;
  }

  async update(id: string, data: Record<string, unknown>): Promise<CostCenter> {
    const [row] = await this.connection()('acc_cost_centers')
      .withSchema(APP)
      .where({ id })
      .update({ ...data, updated_at: this.connection().fn.now() })
      .returning<CostCenter[]>('*');

    if (!row) {
      throw new Error('Failed to update the cost centre.');
    }

    return row;
  }

  /* ------------------------------- defaults ------------------------------ */

  async listDefaults(): Promise<CostCenterDefault[]> {
    const result: { rows: CostCenterDefault[] } = await this.connection().raw(
      `SELECT d.id, d.account_id, a.code AS account_code, a.name AS account_name,
              d.branch_id, d.cost_center_id, c.code AS cost_center_code, d.created_at
         FROM ${APP}.acc_cost_center_defaults d
         JOIN ${APP}.acc_accounts a ON a.id = d.account_id
         JOIN ${APP}.acc_cost_centers c ON c.id = d.cost_center_id
        ORDER BY a.code, d.branch_id NULLS FIRST`,
    );

    return result.rows;
  }

  async upsertDefault(
    accountId: string,
    branchId: string | null,
    costCenterId: string,
    userId: string,
  ): Promise<void> {
    await this.connection().raw(
      `INSERT INTO ${APP}.acc_cost_center_defaults (account_id, branch_id, cost_center_id, created_by)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (account_id, (COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid)))
       DO UPDATE SET cost_center_id = EXCLUDED.cost_center_id, created_by = EXCLUDED.created_by`,
      [accountId, branchId, costCenterId, userId],
    );
  }

  async deleteDefault(id: string): Promise<number> {
    return await this.connection()('acc_cost_center_defaults')
      .withSchema(APP)
      .where({ id })
      .delete();
  }

  async accountBook(
    accountId: string,
    trx?: Knex,
  ): Promise<
    { id: string; book_branch_id: string; account_type: string } | undefined
  > {
    return await this.db(trx)('acc_accounts')
      .withSchema(APP)
      .select('id', 'book_branch_id', 'account_type')
      .where({ id: accountId })
      .first<
        { id: string; book_branch_id: string; account_type: string } | undefined
      >();
  }

  /*
   * Inserts a default cost centre on every untagged line that has one.
   * entryId limits it to one entry; the dates limit it to a range.
   */
  async applyDefaults(
    trx: Knex,
    userId: string | null,
    filter: { entryId?: string; from?: string; to?: string },
  ): Promise<number> {
    const where: string[] = [`e.status IN ('posted', 'reversed')`];
    const params: Knex.RawBinding[] = [userId];

    if (filter.entryId) {
      where.push('l.entry_id = ?');
      params.push(filter.entryId);
    }

    if (filter.from && filter.to) {
      where.push('e.entry_date BETWEEN ?::date AND ?::date');
      params.push(filter.from, filter.to);
    }

    const result: { rows: Array<{ line_id: string }> } = await trx.raw(
      `INSERT INTO ${APP}.acc_line_dimensions (line_id, entry_id, cost_center_id, source, updated_by)
       SELECT l.id, l.entry_id, d.cost_center_id, 'default', ?::uuid
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
         JOIN LATERAL (
              SELECT cd.cost_center_id
                FROM ${APP}.acc_cost_center_defaults cd
                JOIN ${APP}.acc_cost_centers cc
                  ON cc.id = cd.cost_center_id AND cc.status = 'active'
               WHERE cd.account_id = l.account_id
                 AND (cd.branch_id IS NULL OR cd.branch_id = l.branch_id)
               ORDER BY (cd.branch_id IS NOT NULL) DESC
               LIMIT 1
         ) d ON true
        WHERE ${where.join(' AND ')}
       ON CONFLICT (line_id) DO NOTHING
       RETURNING line_id`,
      params,
    );

    return result.rows.length;
  }

  /* --------------------------------- tags --------------------------------- */

  async entryHead(
    entryId: string,
    trx?: Knex,
  ): Promise<EntryHeadRow | undefined> {
    const result: { rows: EntryHeadRow[] } = await this.db(trx).raw(
      `SELECT e.id, e.entry_number, e.status, e.book_branch_id, p.status AS period_status
         FROM ${APP}.acc_journal_entries e
         LEFT JOIN ${APP}.acc_periods p ON p.id = e.period_id
        WHERE e.id = ?`,
      [entryId],
    );

    return result.rows[0];
  }

  async entryTags(entryId: string, trx?: Knex): Promise<LineTag[]> {
    const result: { rows: LineTag[] } = await this.db(trx).raw(
      `SELECT l.line_no, l.id AS line_id, l.account_id, l.debit::text AS debit,
              l.credit::text AS credit, d.cost_center_id, c.code AS cost_center_code,
              d.dimension_1, d.dimension_2, d.project_code, d.source
         FROM ${APP}.acc_journal_lines l
         LEFT JOIN ${APP}.acc_line_dimensions d ON d.line_id = l.id
         LEFT JOIN ${APP}.acc_cost_centers c ON c.id = d.cost_center_id
        WHERE l.entry_id = ?
        ORDER BY l.line_no`,
      [entryId],
    );

    return result.rows;
  }

  async upsertTag(
    trx: Knex,
    row: {
      line_id: string;
      entry_id: string;
      cost_center_id: string | null;
      dimension_1: string | null;
      dimension_2: string | null;
      project_code: string | null;
      source: string;
      user_id: string | null;
    },
  ): Promise<void> {
    await trx.raw(
      `INSERT INTO ${APP}.acc_line_dimensions
              (line_id, entry_id, cost_center_id, dimension_1, dimension_2, project_code, source, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (line_id) DO UPDATE
          SET cost_center_id = EXCLUDED.cost_center_id,
              dimension_1 = EXCLUDED.dimension_1,
              dimension_2 = EXCLUDED.dimension_2,
              project_code = EXCLUDED.project_code,
              source = EXCLUDED.source,
              updated_at = now(),
              updated_by = EXCLUDED.updated_by`,
      [
        row.line_id,
        row.entry_id,
        row.cost_center_id,
        row.dimension_1,
        row.dimension_2,
        row.project_code,
        row.source,
        row.user_id,
      ],
    );
  }

  async insertTagLog(
    trx: Knex,
    row: {
      line_id: string;
      entry_id: string;
      old_cost_center_id: string | null;
      new_cost_center_id: string | null;
      source: string;
      user_id: string | null;
    },
  ): Promise<void> {
    await trx('acc_line_dimension_log').withSchema(APP).insert({
      line_id: row.line_id,
      entry_id: row.entry_id,
      old_cost_center_id: row.old_cost_center_id,
      new_cost_center_id: row.new_cost_center_id,
      source: row.source,
      changed_by: row.user_id,
    });
  }

  /* -------------------------------- reports -------------------------------- */

  async reportRows(
    bookIds: string[],
    from: string,
    to: string,
    branchId: string | null,
  ): Promise<ReportSqlRow[]> {
    const result: { rows: ReportSqlRow[] } = await this.connection().raw(
      `SELECT d.cost_center_id, a.id AS account_id, a.code AS account_code,
              a.name AS account_name, a.account_type,
              SUM(CASE WHEN a.account_type = 'revenue' THEN l.credit - l.debit ELSE 0 END)::text AS revenue,
              SUM(CASE WHEN a.account_type = 'expense' THEN l.debit - l.credit ELSE 0 END)::text AS expense,
              COUNT(*)::text AS lines_count
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
         JOIN ${APP}.acc_accounts a ON a.id = l.account_id
         LEFT JOIN ${APP}.acc_line_dimensions d ON d.line_id = l.id
        WHERE e.status IN ('posted', 'reversed')
          AND e.entry_type <> 'closing'
          AND e.entry_date BETWEEN ?::date AND ?::date
          AND a.account_type IN ('revenue', 'expense')
          AND a.book_branch_id = ANY(?::uuid[])
          AND (?::uuid IS NULL OR a.book_branch_id = ?::uuid)
        GROUP BY d.cost_center_id, a.id, a.code, a.name, a.account_type
        ORDER BY a.code`,
      [from, to, pgUuidArray(bookIds), branchId, branchId],
    );

    return result.rows;
  }

  async lines(
    bookIds: string[],
    costCenterIds: string[],
    from: string,
    to: string,
    limit: number,
    offset: number,
  ): Promise<{ items: CostCenterLineRow[]; total: number }> {
    const params = [from, to, pgUuidArray(bookIds), pgUuidArray(costCenterIds)];
    const base = `
         FROM ${APP}.acc_line_dimensions d
         JOIN ${APP}.acc_journal_lines l ON l.id = d.line_id
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
         JOIN ${APP}.acc_accounts a ON a.id = l.account_id
         JOIN ${APP}.acc_cost_centers c ON c.id = d.cost_center_id
        WHERE e.status IN ('posted', 'reversed')
          AND e.entry_date BETWEEN ?::date AND ?::date
          AND a.book_branch_id = ANY(?::uuid[])
          AND d.cost_center_id = ANY(?::uuid[])`;
    const rows: { rows: CostCenterLineRow[] } = await this.connection().raw(
      `SELECT l.id AS line_id, e.id AS entry_id, e.entry_number,
              e.entry_date::text AS entry_date, l.description,
              a.code AS account_code, a.name AS account_name,
              l.debit::text AS debit, l.credit::text AS credit,
              d.cost_center_id, c.code AS cost_center_code
         ${base}
        ORDER BY e.entry_date, e.entry_number, l.line_no
        LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const count: { rows: CountRow[] } = await this.connection().raw(
      `SELECT COUNT(*)::text AS total ${base}`,
      params,
    );

    return { items: rows.rows, total: Number(count.rows[0]?.total ?? 0) };
  }
}
