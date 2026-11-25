import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type {
  ApprovalDecisionRow,
  ApprovalDocumentType,
  ApprovalLevelRow,
  ApprovalPolicyRow,
  PendingDocumentRow,
} from './approvals.types';

const APP_SCHEMA = 'app';
const POLICIES = 'apr_policies';
const LEVELS = 'apr_policy_levels';
const DECISIONS = 'apr_decisions';

type Db = Knex | Knex.Transaction;

interface UserNameRow {
  id: string;
  username: string;
  full_name: string;
}

interface CodeRow {
  code: string;
}

interface IdRow {
  id: string;
}

interface CountRow {
  count: string | number;
}

interface VoucherTypeNameRow {
  id: string;
  code: string;
  name: string;
}

@Injectable()
export class ApprovalsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.knex.transaction(handler);
  }

  /*
   * ---------- policies ----------
   */

  listPolicies(
    documentType: ApprovalDocumentType | undefined,
  ): Promise<ApprovalPolicyRow[]> {
    const query = this.knex<ApprovalPolicyRow>(POLICIES)
      .withSchema(APP_SCHEMA)
      .select('*')
      .orderBy([
        { column: 'document_type', order: 'asc' },
        { column: 'created_at', order: 'asc' },
      ]);

    if (documentType) {
      void query.where({ document_type: documentType });
    }

    return query;
  }

  findPolicyById(id: string): Promise<ApprovalPolicyRow | undefined> {
    return this.knex<ApprovalPolicyRow>(POLICIES)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .first();
  }

  /*
   * The exact policy row (voucher type or the general one).
   */
  findPolicy(
    db: Db,
    documentType: ApprovalDocumentType,
    voucherTypeId: string | null,
  ): Promise<ApprovalPolicyRow | undefined> {
    const query = db<ApprovalPolicyRow>(POLICIES)
      .withSchema(APP_SCHEMA)
      .where({ document_type: documentType });

    if (voucherTypeId) {
      void query.where({ voucher_type_id: voucherTypeId });
    } else {
      void query.whereNull('voucher_type_id');
    }

    return query.first();
  }

  findLevels(db: Db, policyIds: string[]): Promise<ApprovalLevelRow[]> {
    if (policyIds.length === 0) {
      return Promise.resolve([]);
    }

    return db<ApprovalLevelRow>(LEVELS)
      .withSchema(APP_SCHEMA)
      .whereIn('policy_id', policyIds)
      .orderBy([
        { column: 'policy_id', order: 'asc' },
        { column: 'level_no', order: 'asc' },
      ]);
  }

  async insertPolicy(
    trx: Knex.Transaction,
    data: Partial<ApprovalPolicyRow>,
  ): Promise<ApprovalPolicyRow> {
    const [row] = await trx<ApprovalPolicyRow>(POLICIES)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning('*');

    return row;
  }

  async updatePolicy(
    trx: Knex.Transaction,
    id: string,
    data: Partial<ApprovalPolicyRow>,
  ): Promise<void> {
    await trx<ApprovalPolicyRow>(POLICIES)
      .withSchema(APP_SCHEMA)
      .where({ id })
      .update(data);
  }

  async replaceLevels(
    trx: Knex.Transaction,
    policyId: string,
    levels: Omit<ApprovalLevelRow, 'id' | 'policy_id'>[],
  ): Promise<void> {
    await trx(LEVELS)
      .withSchema(APP_SCHEMA)
      .where({ policy_id: policyId })
      .del();

    if (levels.length === 0) {
      return;
    }

    await trx(LEVELS)
      .withSchema(APP_SCHEMA)
      .insert(
        levels.map((level) => ({
          policy_id: policyId,
          level_no: level.level_no,
          name: level.name,
          role_codes: level.role_codes,
          user_ids: level.user_ids,
          min_amount: level.min_amount ?? null,
          max_amount: level.max_amount ?? null,
        })),
      );
  }

  deletePolicy(id: string): Promise<number> {
    return this.knex(POLICIES).withSchema(APP_SCHEMA).where({ id }).del();
  }

  /*
   * ---------- lookups for the setup ----------
   */

  async activeRoleCodes(codes: string[]): Promise<string[]> {
    if (codes.length === 0) {
      return [];
    }

    const rows = await this.knex<CodeRow>('sec_roles')
      .withSchema(APP_SCHEMA)
      .select('code')
      .whereIn('code', codes)
      .where('is_active', true);

    return rows.map((row) => row.code);
  }

  async activeUserIds(ids: string[]): Promise<string[]> {
    if (ids.length === 0) {
      return [];
    }

    const rows = await this.knex<IdRow>('sec_users')
      .withSchema(APP_SCHEMA)
      .select('id')
      .whereIn('id', ids)
      .where('status', 'active');

    return rows.map((row) => row.id);
  }

  usersByIds(ids: string[]): Promise<UserNameRow[]> {
    if (ids.length === 0) {
      return Promise.resolve([]);
    }

    return this.knex<UserNameRow>('sec_users')
      .withSchema(APP_SCHEMA)
      .select('id', 'username', 'full_name')
      .whereIn('id', ids);
  }

  voucherTypes(ids: string[]): Promise<VoucherTypeNameRow[]> {
    if (ids.length === 0) {
      return Promise.resolve([]);
    }

    return this.knex<VoucherTypeNameRow>('inv_voucher_types')
      .withSchema(APP_SCHEMA)
      .select('id', 'code', 'name')
      .whereIn('id', ids);
  }

  async voucherTypeExists(id: string): Promise<boolean> {
    const row = await this.knex<IdRow>('inv_voucher_types')
      .withSchema(APP_SCHEMA)
      .select('id')
      .where({ id })
      .first();

    return Boolean(row);
  }

  /*
   * Active users that can sign a level at a branch (for notifications).
   */
  async approverUserIds(
    db: Db,
    roleCodes: string[],
    userIds: string[],
    branchId: string | null,
  ): Promise<string[]> {
    const ids = new Set<string>();

    if (userIds.length > 0) {
      const rows = await db<IdRow>('sec_users')
        .withSchema(APP_SCHEMA)
        .select('id')
        .whereIn('id', userIds)
        .where('status', 'active');

      rows.forEach((row) => ids.add(row.id));
    }

    if (roleCodes.length > 0) {
      const result = await db.raw<{ rows: { user_id: string }[] }>(
        `
        SELECT DISTINCT usa.user_id
        FROM ${APP_SCHEMA}.sec_user_scope_assignments usa
        JOIN ${APP_SCHEMA}.sec_roles r ON r.id = usa.role_id
        JOIN ${APP_SCHEMA}.sec_users u ON u.id = usa.user_id
        WHERE r.code = ANY(?::text[])
          AND r.is_active = TRUE
          AND u.status = 'active'
          AND usa.effective_from <= now()
          AND (usa.effective_to IS NULL OR usa.effective_to > now())
          AND (
            usa.scope_type = 'tenant'
            OR (usa.scope_type = 'branch' AND usa.branch_id = ?)
          )
        `,
        [roleCodes, branchId],
      );

      result.rows.forEach((row) => ids.add(row.user_id));
    }

    return [...ids];
  }

  /*
   * ---------- decisions (signatures) ----------
   */

  async rejectedCount(
    db: Db,
    documentType: ApprovalDocumentType,
    documentId: string,
  ): Promise<number> {
    const rows = await db(DECISIONS)
      .withSchema(APP_SCHEMA)
      .where({
        document_type: documentType,
        document_id: documentId,
        decision: 'rejected',
      })
      .count<CountRow[]>('* as count');

    return Number(rows[0]?.count ?? 0);
  }

  findDecisions(
    db: Db,
    documentType: ApprovalDocumentType,
    documentId: string,
  ): Promise<ApprovalDecisionRow[]> {
    return db<ApprovalDecisionRow>(DECISIONS)
      .withSchema(APP_SCHEMA)
      .where({ document_type: documentType, document_id: documentId })
      .orderBy('created_at', 'asc');
  }

  async insertDecision(
    trx: Knex.Transaction,
    data: Omit<ApprovalDecisionRow, 'id' | 'created_at'>,
  ): Promise<ApprovalDecisionRow> {
    const [row] = await trx<ApprovalDecisionRow>(DECISIONS)
      .withSchema(APP_SCHEMA)
      .insert(data)
      .returning('*');

    return row;
  }

  /*
   * ---------- inbox ----------
   */

  async pendingDocuments(): Promise<PendingDocumentRow[]> {
    const result = await this.knex.raw<{ rows: PendingDocumentRow[] }>(`
      SELECT d.*, b.name AS branch_name,
             cu.full_name AS created_by_name,
             su.full_name AS submitted_by_name
      FROM (
        SELECT 'inv_voucher' AS document_type, v.id AS document_id,
               v.voucher_number AS document_number, v.branch_id,
               v.voucher_type_id, v.created_by, v.submitted_by,
               v.submitted_at
        FROM ${APP_SCHEMA}.inv_vouchers v
        WHERE v.status = 'pending_approval'
        UNION ALL
        SELECT 'trf_transfer', t.id, t.transfer_number, t.source_branch_id,
               NULL::uuid, t.created_by, t.submitted_by, t.submitted_at
        FROM ${APP_SCHEMA}.trf_transfers t
        WHERE t.status = 'pending_approval'
        UNION ALL
        SELECT 'inv_stock_count', c.id, c.count_number, c.branch_id,
               NULL::uuid, c.created_by, c.submitted_by, c.submitted_at
        FROM ${APP_SCHEMA}.inv_stock_counts c
        WHERE c.status = 'pending_approval'
        UNION ALL
        SELECT 'pur_request', r.id, r.request_number, r.branch_id,
               NULL::uuid, r.created_by, r.submitted_by, r.submitted_at
        FROM ${APP_SCHEMA}.pur_purchase_requests r
        WHERE r.status = 'pending_approval'
        UNION ALL
        SELECT 'pur_order', o.id, o.po_number, o.branch_id,
               NULL::uuid, o.created_by, o.submitted_by, o.submitted_at
        FROM ${APP_SCHEMA}.pur_purchase_orders o
        WHERE o.status = 'pending_approval'
        UNION ALL
        SELECT 'pur_invoice', i.id, i.invoice_number, i.branch_id,
               NULL::uuid, i.created_by, i.submitted_by, i.submitted_at
        FROM ${APP_SCHEMA}.pur_invoices i
        WHERE i.status = 'pending_approval'
      ) d
      LEFT JOIN ${APP_SCHEMA}.branches b ON b.id = d.branch_id
      LEFT JOIN ${APP_SCHEMA}.sec_users cu ON cu.id = d.created_by
      LEFT JOIN ${APP_SCHEMA}.sec_users su ON su.id = d.submitted_by
      ORDER BY d.submitted_at ASC NULLS LAST
    `);

    return result.rows;
  }
}
