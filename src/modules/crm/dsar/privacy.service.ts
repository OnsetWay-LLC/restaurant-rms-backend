import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { CrmAuditService } from '../common/crm-audit.service';
import type {
  CompleteDsarDto,
  CreateDsarDto,
  ListDsarQueryDto,
  RejectDsarDto,
  RetentionQueryDto,
} from '../dto/crm-extra.dto';

const APP = 'app';

type Row = Record<string, unknown>;

export interface RetentionRow {
  id: string;
  name: string;
  phone: string;
  last_order_at: Date | null;
  created_at: Date;
  lifetime_orders: number;
}
const DSAR_DAYS = 30;

export interface DsarRow {
  id: string;
  customer_id: string;
  request_type: string;
  status: string;
  requested_via: string;
  details: string | null;
  requested_at: Date;
  due_at: Date;
  handled_by: string | null;
  completed_at: Date | null;
  rejection_reason: string | null;
  result: unknown;
  created_by: string | null;
}

/*
 * FR-CRM-010 — privacy: data-subject requests (access, rectify, erase,
 * portability; 30 days; recorded by staff, decision B4), erasure as
 * anonymization (B6, never a real delete) and the retention rule (B5).
 */
@Injectable()
export class PrivacyService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: CrmAuditService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ requests ------------------------- */

  async create(dto: CreateDsarDto, user: AuthenticatedUserContext) {
    const customer = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ id: dto.customer_id })
      .select<{ id: string }[]>('id')
      .first();

    if (!customer) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'Customer was not found.',
      });
    }

    const [row] = await this.db()('crm_dsar_requests')
      .withSchema(APP)
      .insert({
        customer_id: dto.customer_id,
        request_type: dto.request_type,
        details: dto.details ?? null,
        due_at: this.db().raw(`now() + interval '${DSAR_DAYS} days'`),
        created_by: user.claims.sub,
      })
      .returning<DsarRow[]>('*');

    await this.audit.record({
      customerId: dto.customer_id,
      entityType: 'crm_dsar',
      entityId: row.id,
      eventType: 'dsar_created',
      after: { request_type: row.request_type, due_at: row.due_at },
      actorUserId: user.claims.sub,
    });

    return row;
  }

  async list(query: ListDsarQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const base = this.db()('crm_dsar_requests as d')
      .withSchema(APP)
      .join('crm_customers as c', 'c.id', 'd.customer_id');

    if (query.status) base.where('d.status', query.status);
    if (query.customer_id) base.where('d.customer_id', query.customer_id);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('d.id as count');
    const items = await base
      .clone()
      .select(
        'd.id',
        'd.customer_id',
        'c.name as customer_name',
        'd.request_type',
        'd.status',
        'd.requested_at',
        'd.due_at',
        this.db().raw(
          "(d.due_at < now() AND d.status IN ('open','in_progress')) AS overdue",
        ),
      )
      .orderBy('d.due_at', 'asc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  async get(id: string): Promise<DsarRow> {
    const row = await this.db()('crm_dsar_requests')
      .withSchema(APP)
      .where({ id })
      .select<DsarRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CRM_DSAR_NOT_FOUND',
        message: 'The request was not found.',
      });
    }

    return row;
  }

  async start(id: string, user: AuthenticatedUserContext) {
    const row = await this.get(id);

    if (row.status !== 'open') {
      throw new ConflictException({
        code: 'CRM_DSAR_STATE',
        message: 'Only an open request can be started.',
      });
    }

    await this.db()('crm_dsar_requests')
      .withSchema(APP)
      .where({ id })
      .update({ status: 'in_progress', handled_by: user.claims.sub });

    return this.get(id);
  }

  async reject(id: string, dto: RejectDsarDto, user: AuthenticatedUserContext) {
    const row = await this.get(id);

    if (!['open', 'in_progress'].includes(row.status)) {
      throw new ConflictException({
        code: 'CRM_DSAR_STATE',
        message: 'The request is already closed.',
      });
    }

    await this.db()('crm_dsar_requests').withSchema(APP).where({ id }).update({
      status: 'rejected',
      rejection_reason: dto.reason,
      handled_by: user.claims.sub,
      completed_at: this.db().fn.now(),
    });
    await this.audit.record({
      customerId: row.customer_id,
      entityType: 'crm_dsar',
      entityId: id,
      eventType: 'dsar_rejected',
      after: { reason: dto.reason },
      actorUserId: user.claims.sub,
    });

    return this.get(id);
  }

  async complete(
    id: string,
    dto: CompleteDsarDto,
    user: AuthenticatedUserContext,
  ) {
    const row = await this.get(id);

    if (!['open', 'in_progress'].includes(row.status)) {
      throw new ConflictException({
        code: 'CRM_DSAR_STATE',
        message: 'The request is already closed.',
      });
    }

    let result: unknown = null;

    await this.db().transaction(async (trx) => {
      if (row.request_type === 'access' || row.request_type === 'portability') {
        result = await this.exportData(trx, row.customer_id);
      } else if (row.request_type === 'rectify') {
        result = await this.rectify(trx, row.customer_id, dto, user);
      } else {
        await this.anonymize(
          trx,
          row.customer_id,
          user.claims.sub,
          'erasure_request',
        );
        result = { anonymized: true };
      }

      await trx('crm_dsar_requests')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'completed',
          handled_by: user.claims.sub,
          completed_at: trx.fn.now(),
          result: JSON.stringify(result),
        });
      await this.audit.record(
        {
          customerId: row.customer_id,
          entityType: 'crm_dsar',
          entityId: id,
          eventType: 'dsar_completed',
          after: { request_type: row.request_type },
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });

    return this.get(id);
  }

  /* ----------------------------- internals ------------------------- */

  /* everything the restaurant holds about the person */
  async exportData(db: Knex | Knex.Transaction, customerId: string) {
    const [
      customer,
      addresses,
      preferences,
      notes,
      occasions,
      visits,
      wallet,
      walletTx,
      orders,
    ] = (await Promise.all([
      db('crm_customers').withSchema(APP).where({ id: customerId }).first(),
      db('crm_customer_addresses')
        .withSchema(APP)
        .where({ customer_id: customerId }),
      db('crm_customer_preferences')
        .withSchema(APP)
        .where({ customer_id: customerId }),
      db('crm_customer_notes')
        .withSchema(APP)
        .where({ customer_id: customerId }),
      db('crm_customer_occasions')
        .withSchema(APP)
        .where({ customer_id: customerId }),
      db('crm_customer_visits')
        .withSchema(APP)
        .where({ customer_id: customerId }),
      db('crm_wallets')
        .withSchema(APP)
        .where({ customer_id: customerId })
        .first(),
      db('crm_wallet_transactions')
        .withSchema(APP)
        .where({ customer_id: customerId }),
      db('pos_orders')
        .withSchema(APP)
        .where({ customer_id: customerId })
        .select(
          'id',
          'daily_no',
          'business_date',
          'order_type',
          'status',
          'branch_id',
        ),
    ])) as [
      Row | undefined,
      Row[],
      Row[],
      Row[],
      Row[],
      Row[],
      Row | undefined,
      Row[],
      Row[],
    ];

    return {
      generated_at: new Date().toISOString(),
      customer,
      addresses,
      preferences,
      notes,
      occasions,
      visits,
      wallet: wallet ?? null,
      wallet_transactions: walletTx,
      orders,
    };
  }

  private async rectify(
    trx: Knex.Transaction,
    customerId: string,
    dto: CompleteDsarDto,
    user: AuthenticatedUserContext,
  ) {
    const fields = dto.fields ?? {};
    const patch: Record<string, unknown> = {};

    if (fields.name !== undefined) patch.name = fields.name.trim();
    if (fields.email !== undefined) patch.email = fields.email;
    if (fields.dob !== undefined) patch.dob = fields.dob;

    if (Object.keys(patch).length === 0) {
      throw new UnprocessableEntityException({
        code: 'CRM_DSAR_FIELDS_REQUIRED',
        message: 'A rectification request needs the corrected fields.',
      });
    }

    const before = await trx('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .select<Row[]>('name', 'email', 'dob')
      .first();

    await trx('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .update({
        ...patch,
        updated_at: trx.fn.now(),
        updated_by: user.claims.sub,
      });
    await this.audit.record(
      {
        customerId,
        entityType: 'crm_customer',
        entityId: customerId,
        eventType: 'customer_rectified',
        before,
        after: patch,
        actorUserId: user.claims.sub,
      },
      trx,
    );

    return { rectified: Object.keys(patch) };
  }

  /*
   * Erasure = anonymization (B6). Blocked while the wallet holds money or
   * the customer has an open order; the file and its history stay so the
   * invoices remain intact.
   */
  async anonymize(
    trx: Knex.Transaction,
    customerId: string,
    userId: string | null,
    reason: string,
  ): Promise<void> {
    const customer = await trx('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .forUpdate()
      .select<
        {
          id: string;
          anonymized_at: Date | null;
          name: string;
          phone: string;
        }[]
      >('id', 'anonymized_at', 'name', 'phone')
      .first();

    if (!customer) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'Customer was not found.',
      });
    }

    if (customer.anonymized_at) return;

    const blockers: string[] = [];
    const wallet = await trx('crm_wallets')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .select<{ balance: string }[]>('balance')
      .first();

    if (wallet && Number(wallet.balance) > 0) blockers.push('wallet_balance');

    const openOrder = await trx('pos_orders')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .whereIn('status', [
        'draft',
        'confirmed',
        'in_kitchen',
        'ready',
        'served',
        'parked',
      ])
      .select<{ id: string }[]>('id')
      .first();

    if (openOrder) blockers.push('open_order');

    const credit = await trx.raw<{ rows: { owed: string }[] }>(
      `SELECT COALESCE(sum(CASE WHEN p.status = 'completed' THEN p.amount ELSE 0 END), 0)::text AS owed
         FROM ${APP}.pos_payments p
        WHERE p.customer_id = ? AND p.method = 'on_account'`,
      [customerId],
    );

    if (Number(credit.rows[0].owed) > 0) blockers.push('on_account_history');

    if (blockers.filter((b) => b !== 'on_account_history').length > 0) {
      throw new ConflictException({
        code: 'CRM_ERASE_BLOCKED',
        message:
          'The file cannot be anonymized while the wallet holds money or an order is open.',
        blockers,
      });
    }

    await trx('crm_customer_addresses')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .delete();
    await trx('crm_customer_notes')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .delete();
    await trx('crm_customer_occasions')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .delete();
    await trx('crm_customer_preferences')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .delete();

    await trx('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .update({
        name: 'Anonymized customer',
        phone: `ANON-${customerId.slice(0, 8)}`,
        email: null,
        dob: null,
        gender: null,
        acquisition_source: null,
        is_blacklisted: false,
        blacklist_reason: null,
        anonymized_at: trx.fn.now(),
        updated_at: trx.fn.now(),
        updated_by: userId,
      });

    await this.audit.record(
      {
        customerId,
        entityType: 'crm_customer',
        entityId: customerId,
        eventType: 'customer_anonymized',
        after: { reason },
        actorUserId: userId,
      },
      trx,
    );
  }

  /* ----------------------------- retention ------------------------- */

  async retentionCandidates(query: RetentionQueryDto) {
    const settings = await this.db()('crm_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<{ retention_months: number }[]>('retention_months')
      .first();
    const months = settings?.retention_months ?? 36;
    const limit = query.limit ?? 100;
    const items = await this.db()('crm_customers as c')
      .withSchema(APP)
      .leftJoin('crm_wallets as w', 'w.customer_id', 'c.id')
      .whereNull('c.anonymized_at')
      .whereNull('c.merged_into')
      .andWhere((q) => {
        void q.whereRaw(
          `COALESCE(c.last_order_at, c.created_at) < now() - make_interval(months => ?)`,
          [months],
        );
      })
      .andWhere((q) => {
        void q.whereNull('w.customer_id').orWhere('w.balance', 0);
      })
      .select<RetentionRow[]>(
        'c.id',
        'c.name',
        'c.phone',
        'c.last_order_at',
        'c.created_at',
        'c.lifetime_orders',
      )
      .orderByRaw('COALESCE(c.last_order_at, c.created_at) asc')
      .limit(limit);

    return { retention_months: months, items };
  }

  /* anonymizes the chosen (or all listed) inactive customers */
  async runRetention(
    customerIds: string[] | null,
    user: AuthenticatedUserContext | null,
  ) {
    const candidates = (await this.retentionCandidates({ limit: 200 })).items;
    const ids = customerIds
      ? candidates.filter((c) => customerIds.includes(c.id)).map((c) => c.id)
      : candidates.map((c) => c.id);
    let done = 0;
    const skipped: string[] = [];

    for (const id of ids) {
      try {
        await this.db().transaction(async (trx) => {
          await this.anonymize(
            trx,
            id,
            user?.claims.sub ?? null,
            'retention_policy',
          );
        });
        done += 1;
      } catch {
        skipped.push(id);
      }
    }

    return { anonymized: done, skipped };
  }
}
