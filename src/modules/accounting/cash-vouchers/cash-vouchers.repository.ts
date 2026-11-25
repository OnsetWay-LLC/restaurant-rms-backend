import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type {
  CashVoucherKind,
  CashVoucherPartyType,
  CashVoucherView,
} from './cash-vouchers.types';

const APP = 'app';

interface ViewRow {
  id: string;
  voucher_number: string;
  kind: CashVoucherKind;
  voucher_date: string;
  book_branch_id: string;
  party_type: CashVoucherPartyType;
  party_id: string | null;
  amount: string;
  payment_method: CashVoucherView['payment_method'];
  reference: string | null;
  description: string | null;
  journal_entry_id: string;
  source_return_id: string | null;
  debit_note_id: string | null;
  created_by: string | null;
  created_at: Date;
  cash_id: string;
  cash_code: string;
  cash_name: string;
  counter_id: string;
  counter_code: string;
  counter_name: string;
  party_name: string | null;
  entry_status: string;
  entry_number: string;
  reversal_reason: string | null;
  reversed_at: Date | null;
}

export interface CashVoucherFilters {
  book_branch_id: string;
  kind?: CashVoucherKind;
  party_type?: CashVoucherPartyType;
  party_id?: string;
  status?: 'posted' | 'voided';
  from?: string;
  to?: string;
  search?: string;
  page: number;
  limit: number;
}

function toView(row: ViewRow): CashVoucherView {
  return {
    id: row.id,
    voucher_number: row.voucher_number,
    kind: row.kind,
    voucher_date: row.voucher_date,
    book_branch_id: row.book_branch_id,
    cash_account: {
      id: row.cash_id,
      code: row.cash_code,
      name: row.cash_name,
    },
    counter_account: {
      id: row.counter_id,
      code: row.counter_code,
      name: row.counter_name,
    },
    party_type: row.party_type,
    party_id: row.party_id,
    party_name: row.party_name,
    amount: row.amount,
    payment_method: row.payment_method,
    reference: row.reference,
    description: row.description,
    status: row.entry_status === 'reversed' ? 'voided' : 'posted',
    journal_entry_id: row.journal_entry_id,
    source_return_id: row.source_return_id,
    debit_note_id: row.debit_note_id,
    journal_entry_number: row.entry_number,
    void_reason: row.reversal_reason,
    voided_at: row.reversed_at,
    created_by: row.created_by,
    created_at: row.created_at,
  };
}

/*
 * Checklist item #7 — receipt / payment vouchers storage.
 */
@Injectable()
export class CashVouchersRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.knex.transaction(handler);
  }

  /*
   * Gapless per book and kind (RV-000001 / PV-000001): the counter row
   * is locked by the upsert until the transaction ends.
   */
  async nextNumber(
    trx: Knex.Transaction,
    bookBranchId: string,
    kind: CashVoucherKind,
  ): Promise<string> {
    const result = await trx.raw<{ rows: { last_number: number }[] }>(
      `INSERT INTO ${APP}.acc_cash_voucher_sequences (book_branch_id, kind, last_number)
       VALUES (?, ?, 1)
       ON CONFLICT (book_branch_id, kind)
       DO UPDATE SET last_number = ${APP}.acc_cash_voucher_sequences.last_number + 1
       RETURNING last_number`,
      [bookBranchId, kind],
    );
    const next = result.rows[0].last_number;

    return `${kind === 'receipt' ? 'RV' : 'PV'}-${String(next).padStart(6, '0')}`;
  }

  /* a supplier payment still allocated to invoices (not voided) */
  async hasLiveInvoiceAllocations(voucherId: string): Promise<boolean> {
    const rows: unknown = await this.knex('pur_invoice_payments')
      .withSchema(APP)
      .where({ cash_voucher_id: voucherId })
      .whereNull('voided_at')
      .select('id')
      .limit(1);

    return Array.isArray(rows) && rows.length > 0;
  }

  async insert(
    trx: Knex.Transaction,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('acc_cash_vouchers').withSchema(APP).insert(data);
  }

  async partyName(
    trx: Knex.Transaction,
    partyType: CashVoucherPartyType,
    partyId: string,
  ): Promise<{ id: string; name: string } | undefined> {
    const source: Record<string, { table: string; name: string } | undefined> =
      {
        supplier: { table: 'pur_suppliers', name: 'name' },
        delivery_provider: { table: 'dlv_providers', name: 'name' },
        employee: { table: 'hr_employees', name: 'full_name' },
      };
    const ref = source[partyType];

    if (!ref) return undefined;

    const row = await trx(ref.table)
      .withSchema(APP)
      .select<{ id: string; name: string }[]>('id', `${ref.name} as name`)
      .where({ id: partyId })
      .first();

    return row;
  }

  async findView(id: string): Promise<CashVoucherView | undefined> {
    const row = await this.baseQuery().where('v.id', id).first<ViewRow>();

    return row ? toView(row) : undefined;
  }

  async list(
    filters: CashVoucherFilters,
  ): Promise<{ items: CashVoucherView[]; total: number }> {
    const query = this.baseQuery().where(
      'v.book_branch_id',
      filters.book_branch_id,
    );

    if (filters.kind) void query.where('v.kind', filters.kind);
    if (filters.party_type)
      void query.where('v.party_type', filters.party_type);
    if (filters.party_id) void query.where('v.party_id', filters.party_id);
    if (filters.from) void query.where('v.voucher_date', '>=', filters.from);
    if (filters.to) void query.where('v.voucher_date', '<=', filters.to);

    if (filters.status === 'voided') void query.where('je.status', 'reversed');
    if (filters.status === 'posted')
      void query.whereNot('je.status', 'reversed');

    if (filters.search) {
      const like = `%${filters.search}%`;

      void query.where((builder) => {
        void builder
          .whereILike('v.voucher_number', like)
          .orWhereILike('v.reference', like);
      });
    }

    const total = await query
      .clone()
      .clearSelect()
      .count<{ n: string }[]>({ n: 'v.id' })
      .first();
    const rows: unknown = await query
      .clone()
      .orderBy([
        { column: 'v.voucher_date', order: 'desc' },
        { column: 'v.voucher_number', order: 'desc' },
      ])
      .limit(filters.limit)
      .offset((filters.page - 1) * filters.limit);

    return {
      items: (rows as ViewRow[]).map(toView),
      total: Number(total?.n ?? 0),
    };
  }

  private baseQuery(): Knex.QueryBuilder {
    return this.knex
      .from(`${APP}.acc_cash_vouchers as v`)
      .join(`${APP}.acc_accounts as ca`, 'ca.id', 'v.cash_account_id')
      .join(`${APP}.acc_accounts as xa`, 'xa.id', 'v.counter_account_id')
      .join(`${APP}.acc_journal_entries as je`, 'je.id', 'v.journal_entry_id')
      .select(
        'v.id',
        'v.voucher_number',
        'v.kind',
        this.knex.raw('v.voucher_date::text AS voucher_date'),
        'v.book_branch_id',
        'v.party_type',
        'v.party_id',
        this.knex.raw('v.amount::text AS amount'),
        'v.payment_method',
        'v.reference',
        'v.description',
        'v.journal_entry_id',
        'v.source_return_id',
        'v.debit_note_id',
        'v.created_by',
        'v.created_at',
        'ca.id as cash_id',
        'ca.code as cash_code',
        'ca.name as cash_name',
        'xa.id as counter_id',
        'xa.code as counter_code',
        'xa.name as counter_name',
        'je.status as entry_status',
        'je.entry_number',
        'je.reversal_reason',
        'je.reversed_at',
        this.knex.raw(`
          CASE v.party_type
            WHEN 'supplier' THEN (SELECT name FROM ${APP}.pur_suppliers WHERE id = v.party_id)
            WHEN 'delivery_provider' THEN (SELECT name FROM ${APP}.dlv_providers WHERE id = v.party_id)
            WHEN 'employee' THEN (SELECT full_name FROM ${APP}.hr_employees WHERE id = v.party_id)
            ELSE NULL
          END AS party_name`),
      );
  }
}
