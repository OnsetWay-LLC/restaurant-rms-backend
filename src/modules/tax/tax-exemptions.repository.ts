import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { DataScope } from '../../auth/authorization/data-scope';
import { applyBranchScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

type Db = Knex | Knex.Transaction;

const S = 'app';

export interface ExemptionReason {
  id: string;
  code: string;
  name: string;
  requires_certificate: boolean;
  requires_attachment: boolean;
  is_active: boolean;
  sort_order: number;
  created_at: Date;
  updated_at: Date | null;
}

export type ExemptionStatus =
  'pending_approval' | 'approved' | 'rejected' | 'used' | 'cancelled';

export interface ExemptionRow {
  id: string;
  branch_id: string;
  branch_name: string;
  reason_id: string;
  reason_code: string;
  reason_name: string;
  requires_attachment: boolean;
  entity_name: string;
  certificate_no: string | null;
  notes: string | null;
  tax_amount: string;
  currency_code: string;
  status: ExemptionStatus;
  approval_mode: 'threshold' | 'self' | 'manual' | null;
  file_path: string | null;
  file_name: string | null;
  file_mime: string | null;
  file_size: number | null;
  customer_id: string | null;
  requested_by: string | null;
  requested_by_name: string | null;
  requested_at: Date;
  decided_by: string | null;
  decided_by_name: string | null;
  decided_at: Date | null;
  rejection_reason: string | null;
  used_at: Date | null;
  used_document_type: string | null;
  used_document_id: string | null;
  calculation_log_id: string | null;
  cancelled_at: Date | null;
}

async function many<T>(query: Knex.QueryBuilder): Promise<T[]> {
  const rows: unknown = await query;

  return rows as T[];
}

async function first<T>(query: Knex.QueryBuilder): Promise<T | undefined> {
  const row: unknown = await query.first();

  return row as T | undefined;
}

/*
 * TAX part T-3 — exemption reasons and invoice exemptions.
 */
@Injectable()
export class TaxExemptionsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ reasons ------------------------- */

  listReasons(activeOnly: boolean): Promise<ExemptionReason[]> {
    const query = this.knex
      .from(`${S}.tax_exemption_reasons`)
      .select('*')
      .orderBy([
        { column: 'sort_order', order: 'asc' },
        { column: 'name', order: 'asc' },
      ]);

    if (activeOnly) void query.where({ is_active: true });

    return many(query);
  }

  findReason(
    db: Db,
    where: { id?: string; code?: string },
  ): Promise<ExemptionReason | undefined> {
    return first(
      db.from(`${S}.tax_exemption_reasons`).select('*').where(where),
    );
  }

  async insertReason(data: Record<string, unknown>): Promise<string> {
    const rows = await many<{ id: string }>(
      this.knex('tax_exemption_reasons')
        .withSchema(S)
        .insert(data)
        .returning('id'),
    );

    return rows[0].id;
  }

  async updateReason(id: string, data: Record<string, unknown>): Promise<void> {
    await this.knex('tax_exemption_reasons')
      .withSchema(S)
      .where({ id })
      .update(data);
  }

  /* ------------------------------ exemptions ---------------------- */

  async branchThreshold(db: Db, branchId: string): Promise<string | null> {
    const row = await first<{ exemption_approval_threshold: string | null }>(
      db
        .from(`${S}.tax_branch_config`)
        .select('exemption_approval_threshold')
        .where({ branch_id: branchId }),
    );

    return row?.exemption_approval_threshold ?? null;
  }

  async insertExemption(
    db: Db,
    data: Record<string, unknown>,
  ): Promise<string> {
    const rows = await many<{ id: string }>(
      db('tax_invoice_exemptions').withSchema(S).insert(data).returning('id'),
    );

    return rows[0].id;
  }

  async updateExemption(
    db: Db,
    id: string,
    data: Record<string, unknown>,
    whereStatus?: ExemptionStatus[],
  ): Promise<number> {
    const query = db('tax_invoice_exemptions').withSchema(S).where({ id });

    if (whereStatus) void query.whereIn('status', whereStatus);

    return query.update(data);
  }

  findExemption(
    db: Db,
    id: string,
    lock = false,
  ): Promise<ExemptionRow | undefined> {
    const query = this.base(db).where('x.id', id);

    if (lock) void query.forUpdate('x');

    return first(query);
  }

  async listExemptions(
    filter: {
      branch_id?: string;
      status?: string;
      date_from?: string;
      date_to?: string;
      q?: string;
    },
    scope: DataScope,
    limit: number,
    offset: number,
  ): Promise<{ items: ExemptionRow[]; total: number }> {
    const query = this.base(this.knex);

    applyBranchScope(query, 'x.branch_id', scope);

    if (filter.branch_id) void query.where('x.branch_id', filter.branch_id);
    if (filter.status) void query.where('x.status', filter.status);
    if (filter.date_from)
      void query.where('x.requested_at', '>=', filter.date_from);
    if (filter.date_to)
      void query.where(
        'x.requested_at',
        '<',
        this.knex.raw('CAST(? AS date) + 1', [filter.date_to]),
      );
    if (filter.q) {
      const term = `%${filter.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

      void query.where((builder) => {
        void builder
          .whereILike('x.entity_name', term)
          .orWhereILike('x.certificate_no', term)
          .orWhereILike('x.used_document_id', term);
      });
    }

    const [count] = await many<{ n: string }>(
      query.clone().clearSelect().count({ n: '*' }),
    );
    const items = await many<ExemptionRow>(
      query.orderBy('x.requested_at', 'desc').limit(limit).offset(offset),
    );

    return { items, total: Number(count?.n ?? 0) };
  }

  private base(db: Db): Knex.QueryBuilder {
    return db
      .from(`${S}.tax_invoice_exemptions as x`)
      .join(`${S}.branches as b`, 'b.id', 'x.branch_id')
      .join(`${S}.tax_exemption_reasons as r`, 'r.id', 'x.reason_id')
      .leftJoin(`${S}.sec_users as rq`, 'rq.id', 'x.requested_by')
      .leftJoin(`${S}.sec_users as dc`, 'dc.id', 'x.decided_by')
      .select(
        'x.*',
        'b.name as branch_name',
        'r.code as reason_code',
        'r.name as reason_name',
        'r.requires_attachment',
        'rq.full_name as requested_by_name',
        'dc.full_name as decided_by_name',
      );
  }
}
