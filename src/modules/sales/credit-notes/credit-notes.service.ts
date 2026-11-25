import { Inject, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import type { MappingKey } from '../../accounting/accounting.constants';
import { EinvoiceService } from '../../einvoicing/einvoice.service';
import type { BranchLegalIdentity } from '../../organization/ext/tax-identities/branch-legal-identity';
import {
  assertBranchCanIssue,
  findBranchLegalIdentity,
} from '../../organization/ext/tax-identities/branch-legal-identity';
import type { EinvoiceView } from '../../einvoicing/einvoice.service';
import { SalAuditService } from '../common/sal-audit.service';
import { currencyDecimals } from '../common/sal-currency';
import { conflict, notFound, unprocessable } from '../common/sal-errors';
import { SalIdempotencyService } from '../common/sal-idempotency.service';
import { SalLedgerService } from '../common/sal-ledger.service';
import { dec, isRealDate, s4, todayYmd } from '../common/sal-money';
import { SalNumbersService } from '../common/sal-numbers.service';
import { pageOf } from '../common/sal-paging';
import type { PageResult } from '../common/sal-paging';
import { SAL_EINVOICE_GATEWAY } from '../gateways/sal-gateways';
import type { EInvoiceGateway } from '../gateways/sal-gateways';
import { InvoiceBalanceService } from '../invoices/invoice-balance.service';
import { SalesStockService } from '../invoices/sales-stock.service';
import type { InvoiceLineRow, InvoiceRow } from '../invoices/invoices.types';
import { APP, SERIES } from '../sales.constants';

import type {
  ApplyCreditNoteDto,
  CreateCreditNoteDto,
  ListCreditNotesQueryDto,
} from './credit-notes.dto';

export interface CreditNoteRow {
  id: string;
  branch_id: string;
  credit_note_no: string;
  invoice_id: string;
  customer_id: string;
  status: string;
  credit_date: string;
  reason: string;
  goods_returned: boolean;
  goods_condition: string;
  currency_code: string;
  subtotal_amount: string;
  service_charge_amount: string;
  tax_amount: string;
  total_amount: string;
  applied_amount: string;
  refunded_amount: string;
  approved_by: string | null;
  approved_at: Date | null;
  posted_at: Date | null;
  posted_by: string | null;
  e_invoice_id: string | null;
  e_invoice_status: string | null;
  journal_entry_id: string | null;
  client_generated_id: string | null;
  created_at: Date;
  created_by: string | null;
}

export interface CreditNoteLineRow {
  id: string;
  credit_note_id: string;
  invoice_line_id: string;
  qty: string;
  unit_price: string;
  line_amount: string;
  line_service_amount: string;
  line_tax_amount: string;
  /* X5 */
  line_special_tax_amount: string;
  line_total: string;
}

export interface CreditNoteApplicationRow {
  id: string;
  credit_note_id: string;
  invoice_id: string;
  amount: string;
  applied_by: string | null;
  applied_at: Date;
  voided_at: Date | null;
}

export interface CreditNoteView extends CreditNoteRow {
  /* EIN: QR for the printed credit note (placeholder until the authority accepts) */
  einvoice: EinvoiceView;
  /* O1: legal name / tax number / commercial register of the issuing BRANCH */
  seller?: BranchLegalIdentity;
  invoice_no: string;
  customer_name: string;
  unapplied_amount: string;
  lines: CreditNoteLineRow[];
  applications: CreditNoteApplicationRow[];
}

export interface PriorSums {
  qty: Decimal;
  amount: Decimal;
  service: Decimal;
  tax: Decimal;
  special: Decimal;
}

export interface BuiltLine {
  invoice_line_id: string;
  qty: Decimal;
  unit_price: string;
  amount: Decimal;
  service: Decimal;
  tax: Decimal;
  /* X5: the special tax of the line (separate from the sales tax) */
  special: Decimal;
}

/*
 * FR-SAL-004 — credit notes against a posted invoice (returns, price
 * corrections). Cumulative credit never exceeds the invoice; posting reduces
 * the invoice balance, any excess stays as customer credit that can be applied
 * to another invoice or refunded by a payment voucher.
 */
@Injectable()
export class CreditNotesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly numbers: SalNumbersService,
    private readonly ledger: SalLedgerService,
    private readonly audit: SalAuditService,
    private readonly idem: SalIdempotencyService,
    private readonly balances: InvoiceBalanceService,
    @Inject(SAL_EINVOICE_GATEWAY) private readonly eInvoice: EInvoiceGateway,
    private readonly einvoice: EinvoiceService,
    private readonly salesStock: SalesStockService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ reads --------------------------- */

  async get(id: string, scope: DataScope | null): Promise<CreditNoteView> {
    const row = await this.require(this.db(), id);

    if (scope) assertBranchInScope(scope, row.branch_id);

    return this.view(row);
  }

  async list(
    query: ListCreditNotesQueryDto,
    scope: DataScope,
  ): Promise<
    PageResult<CreditNoteRow & { customer_name: string; invoice_no: string }>
  > {
    const { page, limit } = pageOf(query);
    const base = this.db()('sal_credit_notes as n')
      .withSchema(APP)
      .join('sal_customers as c', 'c.id', 'n.customer_id')
      .join('sal_invoices as i', 'i.id', 'n.invoice_id');

    applyBranchScope(base, 'n.branch_id', scope);

    if (query.customer_id) base.where('n.customer_id', query.customer_id);
    if (query.invoice_id) base.where('n.invoice_id', query.invoice_id);
    if (query.branch_id) base.where('n.branch_id', query.branch_id);
    if (query.status) base.where('n.status', query.status);
    if (query.from) base.where('n.credit_date', '>=', query.from);
    if (query.to) base.where('n.credit_date', '<=', query.to);
    if (query.q) {
      base.whereRaw('lower(n.credit_note_no) LIKE ?', [
        `%${query.q.toLowerCase()}%`,
      ]);
    }

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('n.id as count');
    const items = await base
      .clone()
      .select<
        (CreditNoteRow & { customer_name: string; invoice_no: string })[]
      >('n.*', 'c.legal_name_ar as customer_name', 'i.invoice_no as invoice_no')
      .orderBy([
        { column: 'n.credit_date', order: 'desc' },
        { column: 'n.credit_note_no', order: 'desc' },
      ])
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  /* ------------------------------ create -------------------------- */

  async create(
    dto: CreateCreditNoteDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<CreditNoteView> {
    if (dto.client_generated_id) {
      const again = await this.db()('sal_credit_notes')
        .withSchema(APP)
        .where({ client_generated_id: dto.client_generated_id })
        .select<CreditNoteRow[]>('*')
        .first();

      if (again) return this.view(again);
    }

    const date = dto.credit_date ?? todayYmd();

    if (!isRealDate(date)) {
      throw unprocessable('INVALID_DATE', 'credit_date must be a real date.');
    }

    const id = await this.db().transaction(async (trx) => {
      const invoice = await trx('sal_invoices')
        .withSchema(APP)
        .where({ id: dto.invoice_id })
        .forUpdate()
        .select<InvoiceRow[]>('*')
        .first();

      if (!invoice)
        throw notFound('SAL_INVOICE_NOT_FOUND', 'Invoice was not found.');

      assertBranchInScope(scope, invoice.branch_id);

      if (invoice.status !== 'posted') {
        throw unprocessable(
          'SAL_INVOICE_NOT_POSTED',
          'A credit note can only be issued against a posted invoice.',
          { status: invoice.status },
        );
      }

      const built = await this.build(trx, invoice, dto, null);
      const total = built.subtotal
        .plus(built.service)
        .plus(built.tax)
        .plus(built.special);
      const no = await this.numbers.next(trx, {
        series: SERIES.credit_note.code,
        prefix: SERIES.credit_note.prefix,
        frequency: 'yearly',
        branchId: invoice.branch_id,
        date,
      });
      const [note] = await trx('sal_credit_notes')
        .withSchema(APP)
        .insert({
          branch_id: invoice.branch_id,
          credit_note_no: no,
          invoice_id: invoice.id,
          customer_id: invoice.customer_id,
          credit_date: date,
          reason: dto.reason,
          goods_returned: dto.goods_returned ?? false,
          goods_condition: dto.goods_condition ?? 'good',
          currency_code: invoice.currency_code,
          subtotal_amount: s4(built.subtotal),
          service_charge_amount: s4(built.service),
          tax_amount: s4(built.tax.plus(built.special)),
          special_tax_amount: s4(built.special),
          total_amount: s4(total),
          client_generated_id: dto.client_generated_id ?? null,
          created_by: user.claims.sub,
        })
        .returning<CreditNoteRow[]>('*');

      await trx('sal_credit_note_lines')
        .withSchema(APP)
        .insert(
          built.lines.map((line) => ({
            credit_note_id: note.id,
            invoice_line_id: line.invoice_line_id,
            qty: s4(line.qty),
            unit_price: line.unit_price,
            line_amount: s4(line.amount),
            line_service_amount: s4(line.service),
            line_tax_amount: s4(line.tax),
            line_special_tax_amount: s4(line.special),
            line_total: s4(
              line.amount.plus(line.service).plus(line.tax).plus(line.special),
            ),
          })),
        );
      await this.audit.record(
        {
          customerId: invoice.customer_id,
          entityType: 'sal_credit_note',
          entityId: note.id,
          eventType: 'credit_note_created',
          after: {
            credit_note_no: no,
            invoice: invoice.invoice_no,
            total: s4(total),
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return note.id;
    });

    return this.get(id, null);
  }

  async cancel(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<CreditNoteView> {
    await this.db().transaction(async (trx) => {
      const note = await this.lock(trx, id);

      assertBranchInScope(scope, note.branch_id);

      if (note.status !== 'draft') {
        throw conflict(
          'SAL_CREDIT_NOTE_STATUS_INVALID',
          'Only a draft credit note can be cancelled; a posted one is final.',
          { status: note.status },
        );
      }

      await trx('sal_credit_notes')
        .withSchema(APP)
        .where({ id })
        .update({ status: 'cancelled' });
      await this.audit.record(
        {
          customerId: note.customer_id,
          entityType: 'sal_credit_note',
          entityId: id,
          eventType: 'credit_note_cancelled',
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });

    return this.get(id, null);
  }

  /* ---------------------------- approve + post -------------------- */

  async post(
    id: string,
    key: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<CreditNoteView> {
    return this.idem.run(
      key,
      'sal.credit_note.post',
      user.claims.sub,
      { id },
      async () => {
        await this.postNow(id, user, scope);

        return this.get(id, null);
      },
    );
  }

  private async postNow(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<void> {
    const userId = user.claims.sub;

    await this.db().transaction(async (trx) => {
      const note = await this.lock(trx, id);

      assertBranchInScope(scope, note.branch_id);

      if (note.status === 'posted') return;

      /* O1 (BR-ORG-20): a franchise branch needs its own active tax identity */
      await assertBranchCanIssue(trx, note.branch_id, note.credit_date);

      if (note.status !== 'draft') {
        throw conflict(
          'SAL_CREDIT_NOTE_STATUS_INVALID',
          `A ${note.status} credit note cannot be posted.`,
          {
            status: note.status,
          },
        );
      }

      const invoice = await trx('sal_invoices')
        .withSchema(APP)
        .where({ id: note.invoice_id })
        .forUpdate()
        .select<InvoiceRow[]>('*')
        .first();

      if (!invoice || invoice.status !== 'posted') {
        throw unprocessable(
          'SAL_INVOICE_NOT_POSTED',
          'The invoice is no longer posted.',
        );
      }

      /* the caps are checked again: another credit note may have posted */
      const rows = await trx('sal_credit_note_lines')
        .withSchema(APP)
        .where({ credit_note_id: id })
        .select<CreditNoteLineRow[]>('*');

      await this.assertCaps(trx, invoice, rows, id);

      const entryId = await this.ledger.post(
        trx,
        {
          entryDate: note.credit_date,
          entryType: 'sale',
          description: `Credit note ${note.credit_note_no} for ${invoice.invoice_no}`,
          sourceEventId: `sal_credit_note:${id}`,
          branchId: note.branch_id,
          lines: [
            {
              key: invoice.revenue_key as MappingKey,
              side: 'debit',
              amount: dec(note.subtotal_amount),
              description: note.credit_note_no,
            },
            {
              key: 'service_charge',
              side: 'debit',
              amount: dec(note.service_charge_amount),
              description: note.credit_note_no,
            },
            {
              key: 'vat_payable',
              side: 'debit',
              amount: dec(note.tax_amount),
              description: note.credit_note_no,
            },
            {
              key: 'accounts_receivable',
              side: 'credit',
              amount: dec(note.total_amount),
              description: note.credit_note_no,
            },
          ],
        },
        userId,
      );
      /* goods back in good condition return to stock at the cost they left with */
      if (note.goods_returned && note.goods_condition === 'good') {
        await this.salesStock.restockForCreditNote(
          trx,
          {
            id,
            credit_note_no: note.credit_note_no,
            invoice_id: note.invoice_id,
          },
          rows.map((r) => ({ invoice_line_id: r.invoice_line_id, qty: r.qty })),
          user,
          scope,
        );
      }

      const einvoice = await this.eInvoice.issue(trx, {
        kind: 'credit_note',
        document_id: id,
        document_no: note.credit_note_no,
        customer_id: note.customer_id,
        total_amount: note.total_amount,
        tax_amount: note.tax_amount,
        currency_code: note.currency_code,
      });

      await trx('sal_credit_notes').withSchema(APP).where({ id }).update({
        status: 'posted',
        approved_by: userId,
        approved_at: trx.fn.now(),
        posted_at: trx.fn.now(),
        posted_by: userId,
        journal_entry_id: entryId,
        e_invoice_id: einvoice.e_invoice_id,
        e_invoice_status: einvoice.status,
      });

      /* reduce the invoice by what it still owes; the rest stays as credit */
      const balance = dec(invoice.total_amount)
        .minus(invoice.paid_amount)
        .minus(invoice.credited_amount)
        .minus(invoice.written_off_amount);
      const take = Decimal.min(dec(note.total_amount), Decimal.max(balance, 0));

      if (take.gt(0)) {
        await this.applyWithin(trx, note.id, invoice.id, take, userId);
      }

      await this.audit.record(
        {
          customerId: note.customer_id,
          entityType: 'sal_credit_note',
          entityId: id,
          eventType: 'credit_note_posted',
          after: {
            credit_note_no: note.credit_note_no,
            total: note.total_amount,
            applied: s4(take),
            entry: entryId,
          },
          actorUserId: userId,
        },
        trx,
      );
    });
  }

  /* ------------------------------ apply --------------------------- */

  async apply(
    id: string,
    dto: ApplyCreditNoteDto,
    key: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<CreditNoteView> {
    return this.idem.run(
      key,
      'sal.credit_note.apply',
      user.claims.sub,
      { id, dto },
      async () => {
        await this.db().transaction(async (trx) => {
          const note = await this.lock(trx, id);

          assertBranchInScope(scope, note.branch_id);

          if (note.status !== 'posted') {
            throw unprocessable(
              'SAL_CREDIT_NOTE_NOT_POSTED',
              'The credit note is not posted.',
            );
          }

          const invoice = await trx('sal_invoices')
            .withSchema(APP)
            .where({ id: dto.invoice_id })
            .forUpdate()
            .select<InvoiceRow[]>('*')
            .first();

          if (!invoice)
            throw notFound('SAL_INVOICE_NOT_FOUND', 'Invoice was not found.');

          if (invoice.customer_id !== note.customer_id) {
            throw unprocessable(
              'SAL_ALLOCATION_CUSTOMER_MISMATCH',
              'The invoice belongs to another customer.',
            );
          }

          if (invoice.currency_code !== note.currency_code) {
            throw unprocessable(
              'SAL_ALLOCATION_CURRENCY_MISMATCH',
              'The invoice is in another currency.',
            );
          }

          if (invoice.status !== 'posted') {
            throw unprocessable(
              'SAL_INVOICE_NOT_POSTED',
              'Only a posted invoice can receive credit.',
            );
          }

          const amount = dec(dto.amount);
          const free = dec(note.total_amount)
            .minus(note.applied_amount)
            .minus(note.refunded_amount);

          if (amount.gt(free)) {
            throw unprocessable(
              'SAL_ALLOCATION_EXCEEDS_VOUCHER_BALANCE',
              'The amount is more than the unused credit of the credit note.',
              { available: s4(free) },
            );
          }

          const balance = dec(invoice.total_amount)
            .minus(invoice.paid_amount)
            .minus(invoice.credited_amount)
            .minus(invoice.written_off_amount);

          if (amount.gt(balance)) {
            throw unprocessable(
              'SAL_ALLOCATION_EXCEEDS_INVOICE_BALANCE',
              'The amount is more than the open balance of the invoice.',
              { available: s4(balance) },
            );
          }

          await this.applyWithin(trx, id, invoice.id, amount, user.claims.sub);
          await this.audit.record(
            {
              customerId: note.customer_id,
              entityType: 'sal_credit_note',
              entityId: id,
              eventType: 'credit_note_applied',
              after: { invoice: invoice.invoice_no, amount: s4(amount) },
              actorUserId: user.claims.sub,
            },
            trx,
          );
        });

        return this.get(id, null);
      },
    );
  }

  /* ----------------------------- helpers -------------------------- */

  private async applyWithin(
    trx: Knex.Transaction,
    noteId: string,
    invoiceId: string,
    amount: Decimal,
    userId: string,
  ): Promise<void> {
    await trx('sal_credit_note_applications')
      .withSchema(APP)
      .insert({
        credit_note_id: noteId,
        invoice_id: invoiceId,
        amount: s4(amount),
        applied_by: userId,
      });
    await trx('sal_credit_notes')
      .withSchema(APP)
      .where({ id: noteId })
      .update({ applied_amount: trx.raw('applied_amount + ?', [s4(amount)]) });
    await this.balances.refresh(trx, invoiceId);
  }

  /* cumulative credited qty / amounts per invoice line, other notes only */
  private async priorByLine(
    trx: Knex.Transaction,
    invoiceId: string,
    exceptNote: string | null,
  ): Promise<Map<string, PriorSums>> {
    const query = trx('sal_credit_note_lines as l')
      .withSchema(APP)
      .join('sal_credit_notes as n', 'n.id', 'l.credit_note_id')
      .where('n.invoice_id', invoiceId)
      .whereIn('n.status', ['draft', 'posted']);

    if (exceptNote) query.whereNot('n.id', exceptNote);

    const rows = await query.groupBy('l.invoice_line_id').select<
      {
        invoice_line_id: string;
        qty: string;
        amount: string;
        service: string;
        tax: string;
        special: string;
      }[]
    >('l.invoice_line_id', trx.raw('SUM(l.qty) AS qty'), trx.raw('SUM(l.line_amount) AS amount'), trx.raw('SUM(l.line_service_amount) AS service'), trx.raw('SUM(l.line_tax_amount) AS tax'), trx.raw('SUM(l.line_special_tax_amount) AS special'));
    const map = new Map<string, PriorSums>();

    for (const r of rows) {
      map.set(r.invoice_line_id, {
        qty: dec(r.qty),
        amount: dec(r.amount),
        service: dec(r.service),
        tax: dec(r.tax),
        special: dec(r.special),
      });
    }

    return map;
  }

  private async build(
    trx: Knex.Transaction,
    invoice: InvoiceRow,
    dto: CreateCreditNoteDto,
    exceptNote: string | null,
  ): Promise<{
    lines: BuiltLine[];
    subtotal: Decimal;
    service: Decimal;
    /* sales tax + bill rounding (the special tax is separate) */
    tax: Decimal;
    special: Decimal;
  }> {
    const invLines = await trx('sal_invoice_lines')
      .withSchema(APP)
      .where({ invoice_id: invoice.id })
      .select<InvoiceLineRow[]>('*');
    const byId = new Map(invLines.map((l) => [l.id, l]));
    const prior = await this.priorByLine(trx, invoice.id, exceptNote);
    const seen = new Set<string>();
    const lines: BuiltLine[] = [];
    const places = currencyDecimals(invoice.currency_code);

    for (const item of dto.lines) {
      const line = byId.get(item.invoice_line_id);

      if (!line) {
        throw unprocessable(
          'SAL_CREDIT_LINE_NOT_ON_INVOICE',
          'A credited line does not belong to this invoice.',
          { invoice_line_id: item.invoice_line_id },
        );
      }

      if (seen.has(line.id)) {
        throw unprocessable(
          'SAL_CREDIT_LINE_DUPLICATE',
          'A line appears twice in the credit note.',
        );
      }

      seen.add(line.id);

      const before = prior.get(line.id) ?? {
        qty: dec(0),
        amount: dec(0),
        service: dec(0),
        tax: dec(0),
        special: dec(0),
      };
      const qty = dec(item.qty);
      const left = dec(line.qty).minus(before.qty);

      if (qty.gt(left)) {
        throw unprocessable(
          'SAL_CREDIT_EXCEEDS_INVOICE_BALANCE',
          'The credited quantity is more than what is left on the invoice line.',
          { invoice_line_id: line.id, available_qty: s4(left) },
        );
      }

      const last = qty.eq(left);
      const ratio = qty.div(line.qty);
      /* a partial credit is rounded to the decimals of the currency (JOD = 3);
         the credit that finishes the line takes the remainder */
      const part = (full: string, done: Decimal): Decimal =>
        last
          ? dec(full).minus(done)
          : dec(full).mul(ratio).toDecimalPlaces(places, Decimal.ROUND_HALF_UP);

      lines.push({
        invoice_line_id: line.id,
        qty,
        unit_price: line.unit_price,
        amount: part(line.line_subtotal, before.amount),
        service: part(line.line_service_amount, before.service),
        tax: part(line.line_tax_amount, before.tax),
        special: part(line.line_special_tax_amount, before.special),
      });
    }

    let subtotal = lines.reduce((s, l) => s.plus(l.amount), dec(0));
    let service = lines.reduce((s, l) => s.plus(l.service), dec(0));
    let tax = lines.reduce((s, l) => s.plus(l.tax), dec(0));
    let special = lines.reduce((s, l) => s.plus(l.special), dec(0));

    /* the credit that closes the invoice absorbs the header rounding */
    const priorTotals = await this.priorTotals(trx, invoice.id, exceptNote);
    const closes = invLines.every((l) => {
      const done = (prior.get(l.id)?.qty ?? dec(0)).plus(
        lines.find((x) => x.invoice_line_id === l.id)?.qty ?? 0,
      );

      return done.eq(l.qty);
    });

    if (closes) {
      subtotal = dec(invoice.subtotal_amount).minus(priorTotals.subtotal);
      service = dec(invoice.service_charge_amount).minus(priorTotals.service);
      special = dec(invoice.special_tax_amount).minus(priorTotals.special);
      /* the header tax_amount of the invoice and of a note is all taxes: take the special part out */
      tax = dec(invoice.tax_amount)
        .minus(invoice.special_tax_amount)
        .minus(priorTotals.tax.minus(priorTotals.special));

      const last = lines[lines.length - 1];
      const sumAmount = lines.reduce((s, l) => s.plus(l.amount), dec(0));
      const sumService = lines.reduce((s, l) => s.plus(l.service), dec(0));
      const sumTax = lines.reduce((s, l) => s.plus(l.tax), dec(0));

      last.amount = last.amount.plus(subtotal.minus(sumAmount));
      last.service = last.service.plus(service.minus(sumService));
      const sumSpecial = lines.reduce((s, l) => s.plus(l.special), dec(0));

      last.tax = last.tax.plus(tax.minus(sumTax));
      last.special = last.special.plus(special.minus(sumSpecial));
    }

    if (subtotal.plus(service).plus(tax).plus(special).lte(0)) {
      throw unprocessable(
        'SAL_CREDIT_NOTHING',
        'The credit note has no amount.',
      );
    }

    const cap = dec(invoice.total_amount).minus(priorTotals.total);

    if (subtotal.plus(service).plus(tax).plus(special).gt(cap)) {
      throw unprocessable(
        'SAL_CREDIT_EXCEEDS_INVOICE_BALANCE',
        'Credit notes cannot exceed the invoice total.',
        { available: s4(cap) },
      );
    }

    return { lines, subtotal, service, tax, special };
  }

  private async priorTotals(
    trx: Knex.Transaction,
    invoiceId: string,
    exceptNote: string | null,
  ): Promise<{
    subtotal: Decimal;
    service: Decimal;
    /* the header tax_amount of the notes: all taxes, special tax included */
    tax: Decimal;
    special: Decimal;
    total: Decimal;
  }> {
    const query = trx('sal_credit_notes')
      .withSchema(APP)
      .where({ invoice_id: invoiceId })
      .whereIn('status', ['draft', 'posted']);

    if (exceptNote) query.whereNot({ id: exceptNote });

    const rows = await query.select<
      {
        subtotal: string | null;
        service: string | null;
        tax: string | null;
        special: string | null;
        total: string | null;
      }[]
    >(
      trx.raw('SUM(subtotal_amount) AS subtotal'),
      trx.raw('SUM(service_charge_amount) AS service'),
      trx.raw('SUM(tax_amount) AS tax'),
      trx.raw('SUM(special_tax_amount) AS special'),
      trx.raw('SUM(total_amount) AS total'),
    );
    const r = rows[0];

    return {
      subtotal: dec(r?.subtotal),
      service: dec(r?.service),
      tax: dec(r?.tax),
      special: dec(r?.special),
      total: dec(r?.total),
    };
  }

  /* re-check at post time against posted notes of the same invoice */
  private async assertCaps(
    trx: Knex.Transaction,
    invoice: InvoiceRow,
    mine: CreditNoteLineRow[],
    noteId: string,
  ): Promise<void> {
    const prior = await this.priorByLine(trx, invoice.id, noteId);
    const invLines = await trx('sal_invoice_lines')
      .withSchema(APP)
      .where({ invoice_id: invoice.id })
      .select<InvoiceLineRow[]>('id', 'qty');
    const qtyOf = new Map(invLines.map((l) => [l.id, l.qty]));

    for (const line of mine) {
      const done = prior.get(line.invoice_line_id)?.qty ?? dec(0);
      const total = dec(qtyOf.get(line.invoice_line_id));

      if (done.plus(line.qty).gt(total)) {
        throw unprocessable(
          'SAL_CREDIT_EXCEEDS_INVOICE_BALANCE',
          'Another credit note already used this quantity.',
          { invoice_line_id: line.invoice_line_id },
        );
      }
    }
  }

  async require(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<CreditNoteRow> {
    const row = await db('sal_credit_notes')
      .withSchema(APP)
      .where({ id })
      .select<CreditNoteRow[]>('*')
      .first();

    if (!row)
      throw notFound('SAL_CREDIT_NOTE_NOT_FOUND', 'Credit note was not found.');

    return row;
  }

  private async lock(
    trx: Knex.Transaction,
    id: string,
  ): Promise<CreditNoteRow> {
    const row = await trx('sal_credit_notes')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<CreditNoteRow[]>('*')
      .first();

    if (!row)
      throw notFound('SAL_CREDIT_NOTE_NOT_FOUND', 'Credit note was not found.');

    return row;
  }

  private async view(row: CreditNoteRow): Promise<CreditNoteView> {
    const db = this.db();
    const [lines, apps, ctx] = await Promise.all([
      db('sal_credit_note_lines')
        .withSchema(APP)
        .where({ credit_note_id: row.id })
        .select<CreditNoteLineRow[]>('*'),
      db('sal_credit_note_applications')
        .withSchema(APP)
        .where({ credit_note_id: row.id })
        .orderBy('applied_at', 'asc')
        .select<CreditNoteApplicationRow[]>('*'),
      db('sal_invoices as i')
        .withSchema(APP)
        .join('sal_customers as c', 'c.id', 'i.customer_id')
        .where('i.id', row.invoice_id)
        .select<{ invoice_no: string; legal_name_ar: string }[]>(
          'i.invoice_no',
          'c.legal_name_ar',
        )
        .first(),
    ]);
    const unapplied =
      row.status === 'posted'
        ? dec(row.total_amount)
            .minus(row.applied_amount)
            .minus(row.refunded_amount)
        : dec(0);

    return {
      ...row,
      einvoice: await this.einvoice.viewFor('sal_credit_note', row.id),
      seller: await findBranchLegalIdentity(db, row.branch_id, row.credit_date),
      invoice_no: ctx?.invoice_no ?? '',
      customer_name: ctx?.legal_name_ar ?? '',
      unapplied_amount: s4(unapplied),
      lines,
      applications: apps,
    };
  }
}
