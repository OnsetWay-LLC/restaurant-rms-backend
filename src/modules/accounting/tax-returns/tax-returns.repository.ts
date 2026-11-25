import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type {
  ManualInputs,
  PurchaseDocLine,
  TaxReturnFormCode,
  TaxReturnRow,
} from './tax-return.types';

const S = 'app';

@Injectable()
export class TaxReturnsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  transaction<T>(handler: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
    return this.knex.transaction(handler);
  }

  /*
   * Purchase documents of the period whose accounting entry is in the
   * book: posted invoices (+) and posted supplier returns (−), line by
   * line, with the accountant's review of each one. A return takes the
   * review of its own, or of the invoice it returns.
   */
  async purchaseLines(
    bookBranchId: string,
    from: string,
    to: string,
    branchId: string | null,
  ): Promise<
    (PurchaseDocLine & { document_number: string; document_date: string })[]
  > {
    const branch = branchId ? 'AND h.branch_id = ?' : '';
    const result = await this.knex.raw<{ rows: unknown[] }>(
      `SELECT 'invoice' AS document_type, h.id AS document_id,
              h.invoice_number AS document_number, h.invoice_date::text AS document_date,
              COALESCE(g.tax_treatment, 'unknown') AS treatment,
              l.tax_rate::text AS tax_rate,
              CASE WHEN l.item_id IS NOT NULL THEN 'inventory'
                   WHEN a.account_type = 'asset' THEN 'asset'
                   ELSE 'expense' END AS target,
              COALESCE(rv.status, 'unreviewed') AS review_status,
              l.net_amount::text AS net_amount, l.tax_amount::text AS tax_amount
         FROM ${S}.pur_invoice_lines l
         JOIN ${S}.pur_invoices h ON h.id = l.invoice_id AND h.status = 'posted'
         LEFT JOIN ${S}.acc_journal_entries je ON je.id = h.journal_entry_id
         LEFT JOIN ${S}.tax_groups g ON g.code = l.tax_group_code
         LEFT JOIN ${S}.acc_accounts a ON a.id = l.expense_account_id
         LEFT JOIN ${S}.acc_tax_input_reviews rv
                ON rv.document_type = 'invoice' AND rv.document_id = h.id
        WHERE COALESCE(je.book_branch_id, ?::uuid) = ?::uuid
          AND h.invoice_date BETWEEN ?::date AND ?::date ${branch}
       UNION ALL
       SELECT 'supplier_return', h.id, h.return_number, h.return_date::text,
              COALESCE(g.tax_treatment, 'unknown'),
              l.tax_rate::text,
              'inventory',
              COALESCE(rv.status, rvi.status, 'unreviewed'),
              (-l.net_amount)::text, (-l.tax_amount)::text
         FROM ${S}.pur_return_lines l
         JOIN ${S}.pur_returns h ON h.id = l.return_id AND h.status = 'posted'
         LEFT JOIN ${S}.acc_journal_entries je ON je.id = h.tax_journal_entry_id
         LEFT JOIN ${S}.tax_groups g ON g.code = l.tax_group_code
         LEFT JOIN ${S}.acc_tax_input_reviews rv
                ON rv.document_type = 'supplier_return' AND rv.document_id = h.id
         LEFT JOIN ${S}.acc_tax_input_reviews rvi
                ON rvi.document_type = 'invoice' AND rvi.document_id = h.invoice_id
        WHERE COALESCE(je.book_branch_id, ?::uuid) = ?::uuid
          AND h.return_date BETWEEN ?::date AND ?::date ${branch}
        ORDER BY document_date, document_number`,
      [
        bookBranchId,
        bookBranchId,
        from,
        to,
        ...(branchId ? [branchId] : []),
        bookBranchId,
        bookBranchId,
        from,
        to,
        ...(branchId ? [branchId] : []),
      ],
    );

    return result.rows as (PurchaseDocLine & {
      document_number: string;
      document_date: string;
    })[];
  }

  /* the owner's configured standard rates (percent) valid at the end of the period */
  async configuredRates(countryCode: string, at: string): Promise<number[]> {
    const rows = await this.knex(`${S}.tax_rates as r`)
      .join(`${S}.tax_groups as g`, 'g.id', 'r.tax_group_id')
      .where('g.tax_treatment', 'standard')
      .andWhere('r.country_code', countryCode)
      .andWhere('r.effective_from', '<=', at)
      .andWhere((q) => {
        q.whereNull('r.effective_to').orWhere('r.effective_to', '>=', at);
      })
      .whereNull('r.cancelled_at')
      .select<{ rate_value: string }[]>('r.rate_value');

    return [...new Set(rows.map((row) => Number(row.rate_value)))];
  }

  /* the last approved return of the same form and book before `from` */
  priorApproved(
    form: TaxReturnFormCode,
    bookBranchId: string,
    from: string,
    db: Knex = this.knex,
  ): Promise<TaxReturnRow | undefined> {
    return db<TaxReturnRow>('acc_tax_returns')
      .withSchema(S)
      .where({
        form_code: form,
        book_branch_id: bookBranchId,
        status: 'approved',
      })
      .andWhere('period_to', '<', from)
      .orderBy('period_to', 'desc')
      .first();
  }

  findLive(
    form: TaxReturnFormCode,
    bookBranchId: string,
    from: string,
    to: string,
    db: Knex = this.knex,
  ): Promise<TaxReturnRow | undefined> {
    return (
      db<TaxReturnRow>('acc_tax_returns')
        .withSchema(S)
        .where({
          form_code: form,
          book_branch_id: bookBranchId,
          period_from: from,
          period_to: to,
        })
        .whereIn('status', ['draft', 'approved'])
        /* an amendment draft is edited before the approved return it corrects */
        .orderByRaw(`CASE status WHEN 'draft' THEN 0 ELSE 1 END`)
        .first()
    );
  }

  findById(
    id: string,
    db: Knex = this.knex,
  ): Promise<TaxReturnRow | undefined> {
    return db<TaxReturnRow>('acc_tax_returns')
      .withSchema(S)
      .where({ id })
      .first();
  }

  lockById(
    trx: Knex.Transaction,
    id: string,
  ): Promise<TaxReturnRow | undefined> {
    return trx<TaxReturnRow>('acc_tax_returns')
      .withSchema(S)
      .where({ id })
      .forUpdate()
      .first();
  }

  list(filters: {
    book_branch_id?: string;
    form_code?: string;
    status?: string;
  }): Promise<TaxReturnRow[]> {
    const q = this.knex<TaxReturnRow>('acc_tax_returns').withSchema(S);

    if (filters.book_branch_id)
      q.where('book_branch_id', filters.book_branch_id);
    if (filters.form_code) q.where('form_code', filters.form_code);
    if (filters.status) q.where('status', filters.status);

    return q.orderBy('period_from', 'desc').orderBy('created_at', 'desc');
  }

  async insert(
    trx: Knex.Transaction,
    data: Partial<TaxReturnRow> & { manual_inputs: ManualInputs },
  ): Promise<TaxReturnRow> {
    const rows = await trx<TaxReturnRow>('acc_tax_returns')
      .withSchema(S)
      .insert({
        ...data,
        manual_inputs: JSON.stringify(data.manual_inputs),
      } as never)
      .returning('*');

    return rows[0];
  }

  async update(
    trx: Knex.Transaction,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await trx('acc_tax_returns')
      .withSchema(S)
      .where({ id })
      .update({ ...data, updated_at: trx.fn.now() });
  }

  async upsertReview(
    trx: Knex.Transaction,
    data: {
      document_type: 'invoice' | 'supplier_return' | 'customs_declaration';
      document_id: string;
      status: 'eligible' | 'not_eligible';
      reason: string | null;
      reviewed_by: string;
    },
  ): Promise<void> {
    await trx.raw(
      `INSERT INTO ${S}.acc_tax_input_reviews
         (document_type, document_id, status, reason, reviewed_by, reviewed_at)
       VALUES (?, ?, ?, ?, ?, now())
       ON CONFLICT (document_type, document_id)
       DO UPDATE SET status = EXCLUDED.status, reason = EXCLUDED.reason,
                     reviewed_by = EXCLUDED.reviewed_by, reviewed_at = now()`,
      [
        data.document_type,
        data.document_id,
        data.status,
        data.reason,
        data.reviewed_by,
      ],
    );
  }

  /* does the document exist and is it posted? */
  async documentBook(
    type: 'invoice' | 'supplier_return' | 'customs_declaration',
    id: string,
    trx: Knex.Transaction,
  ): Promise<{ exists: boolean; posted: boolean }> {
    const table =
      type === 'invoice'
        ? 'pur_invoices'
        : type === 'supplier_return'
          ? 'pur_returns'
          : 'acc_customs_declarations';
    const row = await trx(table)
      .withSchema(S)
      .where({ id })
      .first<{ status: string } | undefined>('status');

    return { exists: Boolean(row), posted: row?.status === 'posted' };
  }
}
