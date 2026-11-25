import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type {
  OutputGlSourceRow,
  OutputTaxSourceLine,
} from './output-tax-ledger.types';

const S = 'app';

/* same exclusion as the trial balance: the year-closing entry and its reversal */
const EXCLUDE_CLOSING = `AND e.entry_type <> 'closing'
  AND NOT (
    e.entry_type = 'reversal'
    AND e.reverses_entry_id IN (
      SELECT id FROM ${S}.acc_journal_entries WHERE entry_type = 'closing'
    )
  )`;

/* the output VAT (credit − debit) of the document's own journal entry */
const glJoin = (entryAlias: string): string => `
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(gl.credit - gl.debit), 0)::text AS tax
      FROM ${S}.acc_journal_lines gl
     WHERE gl.entry_id = ${entryAlias}.id
       AND gl.account_id = ANY(?::uuid[])
  ) g ON true`;

/* a uuid list as a Postgres array literal (ids come from the database, never from the request) */
const arrayLiteral = (ids: string[]): string => `{${ids.join(',')}}`;

interface Scope {
  bookBranchId: string;
  from: string;
  to: string;
  branchId: string | null;
  outputAccountIds: string[];
}

@Injectable()
export class OutputTaxLedgerRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  private get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /*
   * Every taxable sales line whose accounting entry is in the book and
   * dated in the period (the entry date is what the general ledger
   * uses, so the report and the ledger agree on the period):
   *  - POS invoices: the tax figures the invoice froze in its snapshot
   *  - POS refunds: negative, tax group from the refunded invoice line
   *  - SAL invoices (posted or later voided) and SAL credit notes
   *  - SAL voids: the reversal entry of a voided invoice, negative
   *  - Delivery-platform orders (dlv_platform_order revenue entries)
   */
  async lines(scope: Scope): Promise<OutputTaxSourceLine[]> {
    const gl = arrayLiteral(scope.outputAccountIds);
    const branch = (alias: string): string =>
      scope.branchId ? `AND ${alias}.branch_id = ?::uuid` : '';
    const tail = (): Knex.Value[] => [
      gl,
      scope.bookBranchId,
      scope.from,
      scope.to,
      ...(scope.branchId ? [scope.branchId] : []),
    ];

    const posInvoices = `
      SELECT 'pos_invoice'::text AS document_type, i.id::text AS document_id,
             i.invoice_no::text AS document_number, je.entry_date::text AS document_date,
             je.id::text AS journal_entry_id, i.branch_id::text AS branch_id,
             NULL::text AS party_name,
             (el.value->'tax'->>'tax_group_code')::text AS tax_group_code,
             (el.value->'tax'->>'tax_treatment')::text AS tax_treatment,
             (el.value->'tax'->>'rate')::text AS tax_rate,
             COALESCE(el.value->'tax'->>'net_amount', '0')::numeric::text AS net_amount,
             COALESCE(el.value->'tax'->>'service_charge_amount', '0')::numeric::text AS service_charge_amount,
             COALESCE(el.value->'tax'->>'sales_tax_amount', '0')::numeric::text AS tax_amount,
             (COALESCE((el.value->'tax'->>'exempted_tax_amount')::numeric, 0) > 0) AS exempted_by_decision,
             g.tax AS gl_tax,
             (el.value->>'item_id')::text AS item_id,
             (el.value->>'quantity')::text AS quantity
        FROM ${S}.pos_invoices i
        JOIN ${S}.acc_journal_entries je ON je.id = i.journal_entry_id
        CROSS JOIN LATERAL jsonb_array_elements(i.snapshot->'lines') AS el(value)
        ${glJoin('je')}
       WHERE je.status IN ('posted', 'reversed')
         AND je.book_branch_id = ?::uuid
         AND je.entry_date BETWEEN ?::date AND ?::date
         ${branch('i')}`;

    const posRefunds = `
      SELECT 'pos_refund'::text, r.id::text, r.refund_no::text, je.entry_date::text,
             je.id::text, r.branch_id::text, NULL::text,
             (sl.value->'tax'->>'tax_group_code')::text,
             (sl.value->'tax'->>'tax_treatment')::text,
             (sl.value->'tax'->>'rate')::text,
             (-rl.net_amount)::text, (-rl.service_charge_amount)::text, (-rl.tax_amount)::text,
             (COALESCE((sl.value->'tax'->>'exempted_tax_amount')::numeric, 0) > 0),
             g.tax,
             (sl.value->>'item_id')::text,
             (-rl.quantity)::text
        FROM ${S}.pos_refunds r
        JOIN ${S}.pos_invoices i ON i.id = r.invoice_id
        JOIN ${S}.acc_journal_entries je ON je.id = r.journal_entry_id
        JOIN ${S}.pos_refund_lines rl ON rl.refund_id = r.id
        LEFT JOIN LATERAL (
          SELECT x.value
            FROM jsonb_array_elements(i.snapshot->'lines') AS x(value)
           WHERE x.value->>'id' = rl.order_line_id::text
           LIMIT 1
        ) sl ON true
        ${glJoin('je')}
       WHERE r.status = 'completed'
         AND je.status IN ('posted', 'reversed')
         AND je.book_branch_id = ?::uuid
         AND je.entry_date BETWEEN ?::date AND ?::date
         ${branch('r')}`;

    const salLines = (kind: 'sal_invoice' | 'sal_void'): string => `
      SELECT '${kind}'::text, i.id::text, i.invoice_no::text, je.entry_date::text,
             je.id::text, i.branch_id::text,
             COALESCE(c.legal_name_en, c.legal_name_ar)::text,
             l.tax_group_code::text, tg.tax_treatment::text, l.tax_rate::text,
             ${kind === 'sal_void' ? '(-l.line_subtotal)' : 'l.line_subtotal'}::text,
             ${kind === 'sal_void' ? '(-l.line_service_amount)' : 'l.line_service_amount'}::text,
             ${kind === 'sal_void' ? '(-l.line_tax_amount)' : 'l.line_tax_amount'}::text,
             (i.tax_exemption_id IS NOT NULL AND l.line_tax_amount = 0 AND l.line_subtotal <> 0),
             g.tax,
             l.item_id::text,
             ${kind === 'sal_void' ? '(-l.qty)' : 'l.qty'}::text
        FROM ${S}.sal_invoice_lines l
        JOIN ${S}.sal_invoices i ON i.id = l.invoice_id
        JOIN ${S}.acc_journal_entries je ON ${
          kind === 'sal_void'
            ? 'je.reverses_entry_id = i.journal_entry_id'
            : 'je.id = i.journal_entry_id'
        }
        LEFT JOIN ${S}.sal_customers c ON c.id = i.customer_id
        LEFT JOIN ${S}.tax_groups tg ON tg.code = l.tax_group_code
        ${glJoin('je')}
       WHERE ${kind === 'sal_void' ? `i.status = 'reversed'` : `i.status IN ('posted', 'reversed')`}
         AND je.status IN ('posted', 'reversed')
         AND je.book_branch_id = ?::uuid
         AND je.entry_date BETWEEN ?::date AND ?::date
         ${branch('i')}`;

    const salCreditNotes = `
      SELECT 'sal_credit_note'::text, n.id::text, n.credit_note_no::text, je.entry_date::text,
             je.id::text, n.branch_id::text,
             COALESCE(c.legal_name_en, c.legal_name_ar)::text,
             l.tax_group_code::text, tg.tax_treatment::text, l.tax_rate::text,
             (-cl.line_amount)::text, (-cl.line_service_amount)::text, (-cl.line_tax_amount)::text,
             (i.tax_exemption_id IS NOT NULL AND cl.line_tax_amount = 0 AND cl.line_amount <> 0),
             g.tax,
             l.item_id::text,
             (-cl.qty)::text
        FROM ${S}.sal_credit_note_lines cl
        JOIN ${S}.sal_credit_notes n ON n.id = cl.credit_note_id AND n.status = 'posted'
        JOIN ${S}.sal_invoice_lines l ON l.id = cl.invoice_line_id
        JOIN ${S}.sal_invoices i ON i.id = n.invoice_id
        JOIN ${S}.acc_journal_entries je ON je.id = n.journal_entry_id
        LEFT JOIN ${S}.sal_customers c ON c.id = n.customer_id
        LEFT JOIN ${S}.tax_groups tg ON tg.code = l.tax_group_code
        ${glJoin('je')}
       WHERE je.status IN ('posted', 'reversed')
         AND je.book_branch_id = ?::uuid
         AND je.entry_date BETWEEN ?::date AND ?::date
         ${branch('n')}`;

    /*
     * Delivery-platform orders (revenue entry posted by DlvPlatformOrdersService.postRevenue,
     * gross = items_total incl. tax). One row per order: net = items_total - tax_total,
     * rate implied by tax/net, group = the group of the 'delivery' tax channel.
     */
    const dlvPlatformOrders = `
      SELECT 'dlv_platform_order'::text, o.id::text, o.external_order_id::text, je.entry_date::text,
             je.id::text, o.branch_id::text, p.name::text,
             tg.code::text,
             COALESCE(tg.tax_treatment, 'standard')::text,
             NULL::text,
             (o.items_total - o.tax_total)::text, '0'::text, o.tax_total::text,
             false,
             g.tax,
             NULL::text,
             NULL::text
        FROM ${S}.dlv_platform_orders o
        JOIN ${S}.acc_journal_entries je ON je.id = o.revenue_je_id
        LEFT JOIN ${S}.dlv_providers p ON p.id = o.provider_id
        LEFT JOIN ${S}.tax_channel_groups cg ON cg.channel = 'delivery'
        LEFT JOIN ${S}.tax_groups tg ON tg.id = cg.tax_group_id
        ${glJoin('je')}
       WHERE je.status IN ('posted', 'reversed')
         AND je.book_branch_id = ?::uuid
         AND je.entry_date BETWEEN ?::date AND ?::date
         ${branch('o')}`;

    const sql = `
      ${posInvoices}
      UNION ALL ${posRefunds}
      UNION ALL ${salLines('sal_invoice')}
      UNION ALL ${salLines('sal_void')}
      UNION ALL ${salCreditNotes}
      UNION ALL ${dlvPlatformOrders}
      ORDER BY document_date, document_number`;

    const result = await this.knex.raw<{ rows: OutputTaxSourceLine[] }>(sql, [
      ...tail(),
      ...tail(),
      ...tail(),
      ...tail(),
      ...tail(),
      ...tail(),
    ]);

    return result.rows;
  }

  /*
   * All movements on the output VAT accounts by the module that posted
   * them (cash-voucher payments to the authority and the year closing
   * left out, as in the tax return), to find GL movements that belong
   * to no sales document.
   */
  async glBySource(scope: Scope): Promise<OutputGlSourceRow[]> {
    if (scope.outputAccountIds.length === 0) return [];

    const result = await this.knex.raw<{ rows: OutputGlSourceRow[] }>(
      `SELECT COALESCE(e.source_module, 'manual')::text AS source_module,
              e.entry_type::text AS entry_type,
              COALESCE(SUM(l.credit - l.debit), 0)::text AS amount
         FROM ${S}.acc_journal_lines l
         JOIN ${S}.acc_journal_entries e ON e.id = l.entry_id
        WHERE e.status IN ('posted', 'reversed')
          AND e.entry_date BETWEEN ?::date AND ?::date
          AND e.book_branch_id = ?::uuid
          AND l.account_id = ANY(?::uuid[])
          AND COALESCE(e.source_module, '') <> 'cash_voucher'
          ${scope.branchId ? 'AND l.branch_id = ?::uuid' : ''}
          ${EXCLUDE_CLOSING}
        GROUP BY 1, 2
        ORDER BY 1, 2`,
      [
        scope.from,
        scope.to,
        scope.bookBranchId,
        arrayLiteral(scope.outputAccountIds),
        ...(scope.branchId ? [scope.branchId] : []),
      ],
    );

    return result.rows;
  }
}
