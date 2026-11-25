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
import { MAPPING_KEYS } from '../../accounting/accounting.constants';
import type { MappingKey } from '../../accounting/accounting.constants';
import { JournalEntriesService } from '../../accounting/journal-entries/journal-entries.service';
import { EinvoiceService } from '../../einvoicing/einvoice.service';
import {
  assertBranchCanIssue,
  findBranchLegalIdentity,
} from '../../organization/ext/tax-identities/branch-legal-identity';
import type { ComputeTaxDto } from '../../tax/dto/compute.dto';
import { TaxEngineService } from '../../tax/tax-engine.service';
import type { ComputeResult } from '../../tax/tax-engine.types';
import { SAL_EINVOICE_GATEWAY } from '../gateways/sal-gateways';
import type { EInvoiceGateway } from '../gateways/sal-gateways';
import { SalAuditService } from '../common/sal-audit.service';
import {
  badRequest,
  conflict,
  forbidden,
  notFound,
  unprocessable,
} from '../common/sal-errors';
import { SalIdempotencyService } from '../common/sal-idempotency.service';
import { SalLedgerService } from '../common/sal-ledger.service';
import {
  addDays,
  dec,
  isRealDate,
  s4,
  todayYmd,
  ymd,
} from '../common/sal-money';
import { SalNumbersService } from '../common/sal-numbers.service';
import { pageOf } from '../common/sal-paging';
import type { PageResult } from '../common/sal-paging';
import { SalPermsService } from '../common/sal-perms.service';
import { SalSettingsService } from '../common/sal-settings.service';
import { SalCreditService } from '../customers/credit.service';
import type { SalCustomerRow } from '../customers/credit.service';
import { PriceAgreementsService } from '../pricing/price-agreements.service';
import {
  APP,
  PERM,
  REVENUE_KEYS,
  SERIES,
  WRITE_OFF_MIN_REASON,
} from '../sales.constants';

import { InvoiceBalanceService } from './invoice-balance.service';
import { SalesStockService } from './sales-stock.service';
import type {
  CollectionActivityDto,
  CreateInvoiceDto,
  ListInvoicesQueryDto,
  OverdueQueryDto,
  UpdateInvoiceDto,
  VoidDocumentDto,
} from './invoices.dto';
import type {
  DraftInput,
  InvoiceLineRow,
  InvoiceRow,
  InvoiceView,
  PreparedLine,
} from './invoices.types';

export interface ItemLite {
  id: string;
  name: string;
  base_price: string;
  status: string;
  is_open_price: boolean;
}

export interface BranchLite {
  id: string;
  name: string;
  currency_code: string;
}

export interface ActivityRow {
  id: string;
  invoice_id: string;
  branch_id: string | null;
  activity_type: string;
  promised_pay_date: string | null;
  note: string | null;
  reminder_sent_at: Date | null;
  performed_by: string;
  created_at: Date;
}

export interface OverdueRow {
  id: string;
  invoice_no: string;
  branch_id: string;
  customer_id: string;
  customer_name: string;
  due_date: string;
  total_amount: string;
  balance: string;
  days_overdue: number;
  collection_status: string;
  collector_user_id: string | null;
}

export interface Totals {
  subtotal: Decimal;
  service: Decimal;
  /* all taxes: sales tax + special tax + the bill rounding (as before X5) */
  tax: Decimal;
  /* X5: the special tax part of `tax` */
  special: Decimal;
  total: Decimal;
}

const BAD_DEBT_KEY = 'bad_debt_expense';

/*
 * FR-SAL-003 / 004 — corporate sales invoices.
 * draft -> (pending_approval) -> approved -> posted. Tax comes from
 * TaxEngineService only (BR-SAL-03); the journal from SalLedgerService.
 * A posted invoice is never edited (BR-SAL-05): credit note or void.
 */
@Injectable()
export class SalInvoicesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly credit: SalCreditService,
    private readonly taxEngine: TaxEngineService,
    private readonly prices: PriceAgreementsService,
    private readonly numbers: SalNumbersService,
    private readonly settings: SalSettingsService,
    private readonly ledger: SalLedgerService,
    private readonly audit: SalAuditService,
    private readonly perms: SalPermsService,
    private readonly idem: SalIdempotencyService,
    private readonly balances: InvoiceBalanceService,
    private readonly journals: JournalEntriesService,
    @Inject(SAL_EINVOICE_GATEWAY) private readonly eInvoice: EInvoiceGateway,
    private readonly einvoice: EinvoiceService,
    private readonly salesStock: SalesStockService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ reads --------------------------- */

  async get(id: string, scope: DataScope | null): Promise<InvoiceView> {
    const invoice = await this.require(this.db(), id);

    if (scope) assertBranchInScope(scope, invoice.branch_id);

    return this.view(this.db(), invoice, []);
  }

  async list(
    query: ListInvoicesQueryDto,
    scope: DataScope,
  ): Promise<
    PageResult<InvoiceRow & { customer_name: string; balance: string }>
  > {
    const { page, limit } = pageOf(query);
    const base = this.db()('sal_invoices as i')
      .withSchema(APP)
      .join('sal_customers as c', 'c.id', 'i.customer_id');

    applyBranchScope(base, 'i.branch_id', scope);

    if (query.customer_id) base.where('i.customer_id', query.customer_id);
    if (query.branch_id) base.where('i.branch_id', query.branch_id);
    if (query.status) base.where('i.status', query.status);
    if (query.collection_status) {
      base.where('i.collection_status', query.collection_status);
    }
    if (query.from) base.where('i.invoice_date', '>=', query.from);
    if (query.to) base.where('i.invoice_date', '<=', query.to);
    if (query.q)
      base.whereRaw('lower(i.invoice_no) LIKE ?', [
        `%${query.q.toLowerCase()}%`,
      ]);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('i.id as count');
    const rows = await base
      .clone()
      .select<(InvoiceRow & { customer_name: string })[]>(
        'i.*',
        'c.legal_name_ar as customer_name',
      )
      .orderBy([
        { column: 'i.invoice_date', order: 'desc' },
        { column: 'i.invoice_no', order: 'desc' },
      ])
      .limit(limit)
      .offset((page - 1) * limit);

    return {
      items: rows.map((row) => ({ ...row, balance: this.balanceOf(row) })),
      total: Number(count),
      page,
      limit,
    };
  }

  /* FR-SAL-004 — overdue invoices, longest overdue first */
  async overdue(
    query: OverdueQueryDto,
    scope: DataScope,
  ): Promise<PageResult<OverdueRow>> {
    const { page, limit } = pageOf(query);
    const db = this.db();
    const base = db('sal_invoices as i')
      .withSchema(APP)
      .join('sal_customers as c', 'c.id', 'i.customer_id')
      .where('i.status', 'posted')
      .whereRaw(
        'i.total_amount - i.paid_amount - i.credited_amount - i.written_off_amount > 0',
      )
      .andWhere('i.due_date', '<', todayYmd());

    applyBranchScope(base, 'i.branch_id', scope);

    if (query.collector_id) {
      base.whereRaw('COALESCE(i.collector_user_id, c.collector_user_id) = ?', [
        query.collector_id,
      ]);
    }
    if (query.customer_id) base.where('i.customer_id', query.customer_id);
    if (query.branch_id) base.where('i.branch_id', query.branch_id);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('i.id as count');
    const items = await base
      .clone()
      .select<OverdueRow[]>(
        'i.id',
        'i.invoice_no',
        'i.branch_id',
        'i.customer_id',
        'c.legal_name_ar as customer_name',
        'i.due_date',
        'i.total_amount',
        'i.collection_status',
        db.raw(
          'CAST(i.total_amount - i.paid_amount - i.credited_amount - i.written_off_amount AS text) AS balance',
        ),
        db.raw('(CURRENT_DATE - i.due_date) AS days_overdue'),
        db.raw(
          'COALESCE(i.collector_user_id, c.collector_user_id) AS collector_user_id',
        ),
      )
      .orderByRaw('(CURRENT_DATE - i.due_date) DESC')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  async activities(id: string, scope: DataScope): Promise<ActivityRow[]> {
    const invoice = await this.require(this.db(), id);

    assertBranchInScope(scope, invoice.branch_id);

    return this.db()('sal_collection_activities')
      .withSchema(APP)
      .where({ invoice_id: id })
      .orderBy('created_at', 'desc')
      .select<ActivityRow[]>('*');
  }

  /* ------------------------------ create -------------------------- */

  async create(
    dto: CreateInvoiceDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<InvoiceView> {
    assertBranchInScope(scope, dto.branch_id);

    const userId = user.claims.sub;
    const canOverride = this.perms.can(
      user,
      PERM.creditOverride,
      dto.branch_id,
    );
    const invoice = await this.createDraft(
      {
        customerId: dto.customer_id,
        branchId: dto.branch_id,
        currencyCode: dto.currency_code,
        invoiceDate: dto.invoice_date,
        dueDays: dto.due_date_override_days,
        taxChannel: dto.tax_channel,
        revenueKey: dto.revenue_key,
        exemptionId: dto.tax_exemption_id,
        poReference: dto.po_reference,
        notes: dto.notes,
        clientGeneratedId: dto.client_generated_id,
        lines: dto.lines,
        creditOverride:
          dto.credit_override_reason && canOverride
            ? { userId, reason: dto.credit_override_reason }
            : undefined,
        overrideDenied: !!dto.credit_override_reason && !canOverride,
      },
      userId,
    );

    return this.view(this.db(), invoice, []);
  }

  /*
   * Also used by the contract billing job and the order -> invoice
   * conversion (userId null = the system).
   */
  async createDraft(
    input: DraftInput,
    userId: string | null,
  ): Promise<InvoiceRow> {
    if (input.clientGeneratedId) {
      const again = await this.db()('sal_invoices')
        .withSchema(APP)
        .where({ client_generated_id: input.clientGeneratedId })
        .select<InvoiceRow[]>('*')
        .first();

      if (again) return again;
    }

    const date = input.invoiceDate ?? todayYmd();

    if (!isRealDate(date)) {
      throw unprocessable('INVALID_DATE', 'invoice_date must be a real date.');
    }

    const customer = await this.credit.requireCustomer(
      this.db(),
      input.customerId,
    );

    this.credit.assertStatusAllowsSale(customer);

    const branch = await this.requireBranch(this.db(), input.branchId);

    if (
      input.currencyCode &&
      input.currencyCode.toUpperCase() !== branch.currency_code
    ) {
      throw unprocessable(
        'SAL_CURRENCY_MISMATCH',
        'An invoice is issued in the currency of its branch.',
        { branch_currency: branch.currency_code },
      );
    }

    const settings = await this.settings.get();
    const channel = input.taxChannel ?? settings.tax_channel;
    const revenueKey = input.revenueKey ?? settings.default_revenue_key;

    this.assertRevenueKey(revenueKey);

    const prepared = await this.prepareLines(
      this.db(),
      customer.id,
      input.lines,
      date,
    );
    const exemptionId = await this.pickExemption(
      this.db(),
      input.exemptionId,
      customer,
      branch.id,
    );
    const computed = await this.computeTax({
      branchId: branch.id,
      channel,
      date,
      lines: prepared.lines,
      exemptionId,
      preview: true,
      documentId: null,
      actor: userId,
    });
    const totals = this.totalsOf(computed);

    return this.db().transaction(async (trx) => {
      const check = await this.credit.assertCanSell(trx, {
        customerId: customer.id,
        additional: totals.total,
        branchId: branch.id,
        documentType: 'sal_invoice',
        documentId: null,
        override: input.creditOverride,
        overrideDenied: input.overrideDenied,
      });
      const invoiceNo = await this.numbers.next(trx, {
        series: SERIES.invoice.code,
        prefix: SERIES.invoice.prefix,
        frequency: 'yearly',
        branchId: branch.id,
        date,
      });
      const terms = input.dueDays ?? customer.payment_terms_days;
      const [invoice] = await trx('sal_invoices')
        .withSchema(APP)
        .insert({
          branch_id: branch.id,
          invoice_no: invoiceNo,
          customer_id: customer.id,
          source_contract_id: input.sourceContractId ?? null,
          source_document_id: input.sourceDocumentId ?? null,
          billing_period: input.billingPeriod ?? null,
          invoice_date: date,
          due_date: addDays(date, terms),
          payment_terms_days: terms,
          currency_code: branch.currency_code,
          ...this.headerValues(totals),
          collector_user_id: customer.collector_user_id,
          tax_channel: channel,
          revenue_key: revenueKey,
          tax_exemption_id: exemptionId,
          credit_hold_id: check.hold_id,
          po_reference: input.poReference ?? null,
          notes: input.notes ?? null,
          client_generated_id: input.clientGeneratedId ?? null,
          created_by: userId,
        })
        .returning<InvoiceRow[]>('*');

      await this.insertLines(trx, invoice.id, prepared.lines, computed);
      await this.audit.record(
        {
          customerId: customer.id,
          entityType: 'sal_invoice',
          entityId: invoice.id,
          eventType: 'invoice_created',
          after: {
            invoice_no: invoice.invoice_no,
            total: invoice.total_amount,
            override: check.hold_id,
          },
          actorUserId: userId,
        },
        trx,
      );

      return invoice;
    });
  }

  /* ------------------------------ update -------------------------- */

  async update(
    id: string,
    dto: UpdateInvoiceDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<InvoiceView> {
    const current = await this.require(this.db(), id);

    assertBranchInScope(scope, current.branch_id);

    if (current.status !== 'draft') {
      throw conflict(
        'SAL_INVOICE_NOT_EDITABLE',
        current.status === 'posted'
          ? 'A posted invoice cannot be edited; issue a credit note instead.'
          : 'Only a draft invoice can be edited.',
        { status: current.status },
      );
    }

    const userId = user.claims.sub;
    const customer = await this.credit.requireCustomer(
      this.db(),
      current.customer_id,
    );
    const date = dto.invoice_date ?? ymd(current.invoice_date);

    if (!isRealDate(date)) {
      throw unprocessable('INVALID_DATE', 'invoice_date must be a real date.');
    }

    const channel = dto.tax_channel ?? current.tax_channel;
    const revenueKey = dto.revenue_key ?? current.revenue_key;

    this.assertRevenueKey(revenueKey);

    const existingLines = await this.linesOf(this.db(), id);
    const sourceLines =
      dto.lines ??
      existingLines.map((line) => ({
        item_id: line.item_id ?? undefined,
        description: line.description ?? undefined,
        qty: line.qty,
        free_qty: line.free_qty,
        unit_price: line.unit_price,
        discount_amount: line.discount_amount,
        tax_group_code: line.tax_group_code ?? undefined,
      }));
    const prepared = await this.prepareLines(
      this.db(),
      customer.id,
      sourceLines,
      date,
    );
    const exemptionId = dto.tax_exemption_id
      ? await this.pickExemption(
          this.db(),
          dto.tax_exemption_id,
          customer,
          current.branch_id,
        )
      : current.tax_exemption_id;
    const computed = await this.computeTax({
      branchId: current.branch_id,
      channel,
      date,
      lines: prepared.lines,
      exemptionId,
      preview: true,
      documentId: null,
      actor: userId,
    });
    const totals = this.totalsOf(computed);
    const canOverride = this.perms.can(
      user,
      PERM.creditOverride,
      current.branch_id,
    );

    await this.db().transaction(async (trx) => {
      const locked = await this.lock(trx, id);

      if (locked.status !== 'draft') {
        throw conflict(
          'SAL_INVOICE_NOT_EDITABLE',
          'Only a draft invoice can be edited.',
        );
      }

      let holdId = locked.credit_hold_id;

      if (dto.lines) {
        const check = await this.credit.assertCanSell(trx, {
          customerId: customer.id,
          additional: totals.total,
          branchId: current.branch_id,
          documentType: 'sal_invoice',
          documentId: id,
          override:
            dto.credit_override_reason && canOverride
              ? { userId, reason: dto.credit_override_reason }
              : undefined,
          overrideDenied: !!dto.credit_override_reason && !canOverride,
        });

        holdId = check.hold_id ?? holdId;
      }

      const terms = dto.due_date_override_days ?? locked.payment_terms_days;

      await trx('sal_invoices')
        .withSchema(APP)
        .where({ id })
        .update({
          invoice_date: date,
          payment_terms_days: terms,
          due_date: addDays(date, terms),
          ...this.headerValues(totals),
          tax_channel: channel,
          revenue_key: revenueKey,
          tax_exemption_id: exemptionId,
          credit_hold_id: holdId,
          po_reference: dto.po_reference ?? locked.po_reference,
          notes: dto.notes ?? locked.notes,
          updated_at: trx.fn.now(),
          updated_by: userId,
        });
      await trx('sal_invoice_lines')
        .withSchema(APP)
        .where({ invoice_id: id })
        .delete();
      await this.insertLines(trx, id, prepared.lines, computed);
      await this.audit.record(
        {
          customerId: customer.id,
          entityType: 'sal_invoice',
          entityId: id,
          eventType: 'invoice_updated',
          before: { total: locked.total_amount },
          after: { total: s4(totals.total) },
          actorUserId: userId,
        },
        trx,
      );
    });

    return this.get(id, null);
  }

  /* ------------------------ approval flow ------------------------- */

  async submit(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<InvoiceView> {
    await this.transition(
      id,
      user,
      scope,
      ['draft'],
      'pending_approval',
      'invoice_submitted',
      {
        submitted_at: new Date(),
      },
    );

    return this.get(id, null);
  }

  async approve(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<InvoiceView> {
    await this.transition(
      id,
      user,
      scope,
      ['draft', 'pending_approval'],
      'approved',
      'invoice_approved',
      { approved_at: new Date(), approved_by: user.claims.sub },
    );

    return this.get(id, null);
  }

  async cancel(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<InvoiceView> {
    await this.transition(
      id,
      user,
      scope,
      ['draft', 'pending_approval', 'approved'],
      'cancelled',
      'invoice_cancelled',
      {},
    );

    return this.get(id, null);
  }

  private async transition(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    from: string[],
    to: string,
    event: string,
    extra: Record<string, unknown>,
  ): Promise<void> {
    await this.db().transaction(async (trx) => {
      const invoice = await this.lock(trx, id);

      assertBranchInScope(scope, invoice.branch_id);

      if (!from.includes(invoice.status)) {
        throw conflict(
          'SAL_INVOICE_STATUS_INVALID',
          `A ${invoice.status} invoice cannot move to ${to}.`,
          { status: invoice.status },
        );
      }

      await trx('sal_invoices')
        .withSchema(APP)
        .where({ id })
        .update({
          ...extra,
          status: to,
          updated_at: trx.fn.now(),
          updated_by: user.claims.sub,
        });
      await this.audit.record(
        {
          customerId: invoice.customer_id,
          entityType: 'sal_invoice',
          entityId: id,
          eventType: event,
          before: { status: invoice.status },
          after: { status: to },
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });
  }

  /* ------------------------------- post --------------------------- */

  async post(
    id: string,
    key: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<InvoiceView> {
    return this.idem.run(key, 'sal.invoice.post', user.claims.sub, { id }, () =>
      this.postNow(id, user, scope),
    );
  }

  private async postNow(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<InvoiceView> {
    const current = await this.require(this.db(), id);

    assertBranchInScope(scope, current.branch_id);

    if (current.status === 'posted') return this.get(id, null);

    /* O1 (BR-ORG-20): a franchise branch needs its own active tax identity */
    await assertBranchCanIssue(
      this.db(),
      current.branch_id,
      current.invoice_date,
    );

    const settings = await this.settings.get();

    if (!['draft', 'approved'].includes(current.status)) {
      throw conflict(
        'SAL_INVOICE_STATUS_INVALID',
        `A ${current.status} invoice cannot be posted.`,
        { status: current.status },
      );
    }

    if (settings.invoice_approval_required && current.status !== 'approved') {
      throw conflict(
        'SAL_APPROVAL_REQUIRED',
        'This restaurant requires the invoice to be approved before posting.',
      );
    }

    const userId = user.claims.sub;
    const customer = await this.credit.requireCustomer(
      this.db(),
      current.customer_id,
    );
    const existingLines = await this.linesOf(this.db(), id);
    const prepared = existingLines.map((line): PreparedLine => ({
      line_no: line.line_no,
      item_id: line.item_id,
      description: line.description,
      qty: line.qty,
      free_qty: line.free_qty,
      unit_price: line.unit_price,
      discount_amount: line.discount_amount,
      tax_group_code: line.tax_group_code,
      price_source: line.price_source as PreparedLine['price_source'],
      price_agreement_id: line.price_agreement_id,
      source_document_line_id: line.source_document_line_id,
    }));

    /* tax.compute for real: it also uses up an invoice exemption */
    const computed = await this.computeTax({
      branchId: current.branch_id,
      channel: current.tax_channel,
      date: ymd(current.invoice_date),
      lines: prepared,
      exemptionId: current.tax_exemption_id,
      preview: false,
      documentId: id,
      actor: userId,
    });
    const totals = this.totalsOf(computed);

    await this.db().transaction(async (trx) => {
      const invoice = await this.lock(trx, id);

      if (!['draft', 'approved'].includes(invoice.status)) {
        throw conflict(
          'SAL_INVOICE_STATUS_INVALID',
          'The invoice changed meanwhile.',
        );
      }

      if (settings.max_monthly_invoices !== null) {
        const month = ymd(invoice.invoice_date).slice(0, 7);
        const [{ count }] = await trx('sal_invoices')
          .withSchema(APP)
          .where({ status: 'posted' })
          .whereRaw("to_char(invoice_date, 'YYYY-MM') = ?", [month])
          .count<{ count: string }[]>('id as count');

        if (Number(count) >= settings.max_monthly_invoices) {
          throw forbidden(
            'ENTITLEMENT_EXCEEDED',
            'The plan limit of invoices this month was reached.',
          );
        }
      }

      /* an override taken at creation covers the same or a smaller amount */
      const covered =
        invoice.credit_hold_id !== null &&
        totals.total.lte(invoice.total_amount);

      if (!covered) {
        await this.credit.assertCanSell(trx, {
          customerId: invoice.customer_id,
          additional: totals.total,
          alreadyCommitted:
            invoice.status === 'approved'
              ? dec(invoice.total_amount)
              : undefined,
          branchId: invoice.branch_id,
          documentType: 'sal_invoice',
          documentId: id,
        });
      } else {
        await this.credit.requireCustomer(trx, invoice.customer_id, true);
      }

      await this.rewriteLines(trx, id, prepared, computed);

      const entryId = await this.ledger.post(
        trx,
        {
          entryDate: ymd(invoice.invoice_date),
          entryType: 'sale',
          description: `Sales invoice ${invoice.invoice_no}`,
          sourceEventId: `sal_invoice:${id}`,
          branchId: invoice.branch_id,
          rule: {
            eventKey: 'sal.invoice',
            amounts: {
              net: s4(totals.subtotal),
              service: s4(totals.service),
              tax: s4(totals.tax),
              total: s4(totals.total),
            },
            context: { revenue_key: invoice.revenue_key },
          },
          lines: [
            {
              key: 'accounts_receivable',
              side: 'debit',
              amount: totals.total,
              description: invoice.invoice_no,
            },
            {
              key: invoice.revenue_key as MappingKey,
              side: 'credit',
              amount: totals.subtotal,
              description: invoice.invoice_no,
            },
            {
              key: 'service_charge',
              side: 'credit',
              amount: totals.service,
              description: invoice.invoice_no,
            },
            {
              key: 'vat_payable',
              side: 'credit',
              amount: totals.tax,
              description: invoice.invoice_no,
            },
          ],
        },
        userId,
      );
      /* cost of sales: the recipe ingredients leave the sales warehouse */
      await this.salesStock.issueForInvoice(
        trx,
        {
          id,
          branch_id: invoice.branch_id,
          invoice_no: invoice.invoice_no,
        },
        await this.linesOf(trx, id),
        user,
        scope,
      );

      const einvoice = await this.eInvoice.issue(trx, {
        kind: 'invoice',
        document_id: id,
        document_no: invoice.invoice_no,
        customer_id: invoice.customer_id,
        total_amount: s4(totals.total),
        tax_amount: s4(totals.tax),
        currency_code: invoice.currency_code,
      });

      await trx('sal_invoices')
        .withSchema(APP)
        .where({ id })
        .update({
          ...this.headerValues(totals),
          status: 'posted',
          posted_at: trx.fn.now(),
          posted_by: userId,
          journal_entry_id: entryId,
          tax_calculation_log_id: computed.calculation_log_id,
          e_invoice_id: einvoice.e_invoice_id,
          e_invoice_status: einvoice.status,
          updated_at: trx.fn.now(),
          updated_by: userId,
        });

      if (
        invoice.tax_exemption_id &&
        customer.tax_exemption_id === invoice.tax_exemption_id
      ) {
        await trx('sal_customers')
          .withSchema(APP)
          .where({ id: customer.id })
          .update({ tax_exemption_id: null });
      }

      await this.balances.refresh(trx, id);
      await this.audit.record(
        {
          customerId: invoice.customer_id,
          entityType: 'sal_invoice',
          entityId: id,
          eventType: 'invoice_posted',
          before: { status: invoice.status, total: invoice.total_amount },
          after: { status: 'posted', total: s4(totals.total), entry: entryId },
          actorUserId: userId,
        },
        trx,
      );
    });

    return this.get(id, null);
  }

  /* ------------------------------- void --------------------------- */

  async voidInvoice(
    id: string,
    dto: VoidDocumentDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<InvoiceView> {
    const invoice = await this.require(this.db(), id);

    assertBranchInScope(scope, invoice.branch_id);

    if (invoice.status !== 'posted') {
      throw conflict(
        'SAL_INVOICE_STATUS_INVALID',
        'Only a posted invoice can be voided.',
        {
          status: invoice.status,
        },
      );
    }

    if (
      dec(invoice.paid_amount).gt(0) ||
      dec(invoice.credited_amount).gt(0) ||
      dec(invoice.written_off_amount).gt(0)
    ) {
      throw conflict(
        'SAL_INVOICE_HAS_SETTLEMENTS',
        'This invoice has payments, credit notes or a write-off; correct it with a credit note.',
      );
    }

    await this.assertApprover(
      dto.approved_by,
      user,
      PERM.invoiceVoidApprove,
      invoice.branch_id,
    );

    /* the journal reversal runs in the accounting service's own transaction */
    await this.journals.reverseEntry(
      invoice.journal_entry_id as string,
      { reason: dto.reason },
      user,
    );
    await this.db().transaction(async (trx) => {
      await this.lock(trx, id);
      await trx('sal_invoices').withSchema(APP).where({ id }).update({
        status: 'reversed',
        voided_at: trx.fn.now(),
        voided_by: user.claims.sub,
        void_reason: dto.reason,
        void_approved_by: dto.approved_by,
        updated_at: trx.fn.now(),
      });
      await this.salesStock.reverseForInvoice(
        trx,
        id,
        `Void of invoice ${invoice.invoice_no}: ${dto.reason}`,
        user.claims.sub,
      );
      await this.audit.record(
        {
          customerId: invoice.customer_id,
          entityType: 'sal_invoice',
          entityId: id,
          eventType: 'invoice_voided',
          after: { reason: dto.reason, approved_by: dto.approved_by },
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });

    /* EIN: an accepted invoice is reversed at the authority by a credit note (never throws) */
    await this.einvoice.onSalInvoiceVoided(id, user.claims.sub);

    return this.get(id, null);
  }

  /* ----------------------- collection & write-off ----------------- */

  async addActivity(
    id: string,
    dto: CollectionActivityDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<ActivityRow> {
    if (dto.activity_type === 'promise_to_pay') {
      if (!dto.promised_pay_date || !isRealDate(dto.promised_pay_date)) {
        throw unprocessable(
          'SAL_PROMISE_DATE_REQUIRED',
          'A promise to pay needs a promised_pay_date.',
          { field: 'promised_pay_date' },
        );
      }

      if (dto.promised_pay_date < todayYmd()) {
        throw unprocessable(
          'SAL_PROMISE_DATE_PAST',
          'The promised date cannot be in the past.',
          { field: 'promised_pay_date' },
        );
      }
    }

    return this.db().transaction(async (trx) => {
      const invoice = await this.lock(trx, id);

      assertBranchInScope(scope, invoice.branch_id);

      if (invoice.status !== 'posted') {
        throw conflict(
          'SAL_INVOICE_STATUS_INVALID',
          'Follow-up is recorded on posted invoices only.',
        );
      }

      if (
        this.balanceOf(invoice) === '0.0000' ||
        dec(this.balanceOf(invoice)).lte(0)
      ) {
        throw conflict('SAL_INVOICE_PAID', 'This invoice has no open balance.');
      }

      const [row] = await trx('sal_collection_activities')
        .withSchema(APP)
        .insert({
          invoice_id: id,
          branch_id: invoice.branch_id,
          activity_type: dto.activity_type,
          promised_pay_date: dto.promised_pay_date ?? null,
          note: dto.note ?? null,
          performed_by: user.claims.sub,
        })
        .returning<ActivityRow[]>('*');

      await this.balances.refresh(trx, id);
      await this.audit.record(
        {
          customerId: invoice.customer_id,
          entityType: 'sal_invoice',
          entityId: id,
          eventType: 'collection_activity_logged',
          after: {
            type: dto.activity_type,
            promised: dto.promised_pay_date ?? null,
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return row;
    });
  }

  async writeOff(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<InvoiceView> {
    const text = reason.trim();

    if (text.length < WRITE_OFF_MIN_REASON) {
      throw unprocessable(
        'SAL_WRITE_OFF_REASON_SHORT',
        `The reason must be at least ${WRITE_OFF_MIN_REASON} characters.`,
        { field: 'reason' },
      );
    }

    await this.db().transaction(async (trx) => {
      const invoice = await this.lock(trx, id);

      assertBranchInScope(scope, invoice.branch_id);

      if (invoice.status !== 'posted') {
        throw conflict(
          'SAL_INVOICE_STATUS_INVALID',
          'Only a posted invoice can be written off.',
        );
      }

      const balance = dec(this.balanceOf(invoice));

      if (balance.lte(0)) {
        throw conflict('SAL_INVOICE_PAID', 'This invoice has no open balance.');
      }

      const entryId = await this.ledger.post(
        trx,
        {
          entryDate: todayYmd(),
          entryType: 'manual',
          description: `Bad debt write-off ${invoice.invoice_no}`,
          sourceEventId: `sal_invoice_writeoff:${id}`,
          branchId: invoice.branch_id,
          lines: [
            {
              key: this.badDebtKey(),
              side: 'debit',
              amount: balance,
              description: text.slice(0, 100),
            },
            {
              key: 'accounts_receivable',
              side: 'credit',
              amount: balance,
              description: invoice.invoice_no,
            },
          ],
        },
        user.claims.sub,
      );

      await trx('sal_invoices')
        .withSchema(APP)
        .where({ id })
        .update({
          written_off_amount: s4(dec(invoice.written_off_amount).plus(balance)),
          written_off_at: trx.fn.now(),
          written_off_by: user.claims.sub,
          write_off_reason: text,
          updated_at: trx.fn.now(),
        });
      await trx('sal_collection_activities').withSchema(APP).insert({
        invoice_id: id,
        branch_id: invoice.branch_id,
        activity_type: 'written_off',
        note: text,
        performed_by: user.claims.sub,
      });
      await this.balances.refresh(trx, id);
      await this.audit.record(
        {
          customerId: invoice.customer_id,
          entityType: 'sal_invoice',
          entityId: id,
          eventType: 'invoice_written_off',
          after: { amount: s4(balance), reason: text, entry: entryId },
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });

    return this.get(id, null);
  }

  /* the expense account of a write-off: a dedicated key when accounting has one */
  private badDebtKey(): MappingKey {
    const known = (MAPPING_KEYS as readonly string[]).includes(BAD_DEBT_KEY);

    return known
      ? (BAD_DEBT_KEY as string as MappingKey)
      : 'returns_after_shift';
  }

  /* ----------------------------- helpers -------------------------- */

  balanceOf(
    invoice: Pick<
      InvoiceRow,
      | 'total_amount'
      | 'paid_amount'
      | 'credited_amount'
      | 'written_off_amount'
      | 'status'
    >,
  ): string {
    if (invoice.status !== 'posted') return '0.0000';

    return s4(
      dec(invoice.total_amount)
        .minus(invoice.paid_amount)
        .minus(invoice.credited_amount)
        .minus(invoice.written_off_amount),
    );
  }

  async require(db: Knex | Knex.Transaction, id: string): Promise<InvoiceRow> {
    const row = await db('sal_invoices')
      .withSchema(APP)
      .where({ id })
      .select<InvoiceRow[]>('*')
      .first();

    if (!row) throw notFound('SAL_INVOICE_NOT_FOUND', 'Invoice was not found.');

    return row;
  }

  async lock(trx: Knex.Transaction, id: string): Promise<InvoiceRow> {
    const row = await trx('sal_invoices')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<InvoiceRow[]>('*')
      .first();

    if (!row) throw notFound('SAL_INVOICE_NOT_FOUND', 'Invoice was not found.');

    return row;
  }

  async linesOf(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<InvoiceLineRow[]> {
    return db('sal_invoice_lines')
      .withSchema(APP)
      .where({ invoice_id: id })
      .orderBy('line_no', 'asc')
      .select<InvoiceLineRow[]>('*');
  }

  private async view(
    db: Knex | Knex.Transaction,
    invoice: InvoiceRow,
    warnings: string[],
  ): Promise<InvoiceView> {
    const [lines, customer] = await Promise.all([
      this.linesOf(db, invoice.id),
      db('sal_customers')
        .withSchema(APP)
        .where({ id: invoice.customer_id })
        .select<{ id: string; customer_no: string; legal_name_ar: string }[]>(
          'id',
          'customer_no',
          'legal_name_ar',
        )
        .first(),
    ]);

    return {
      ...invoice,
      einvoice: await this.einvoice.viewFor('sal_invoice', invoice.id),
      seller: await findBranchLegalIdentity(
        db,
        invoice.branch_id,
        invoice.invoice_date,
      ),
      balance: this.balanceOf(invoice),
      customer: {
        id: invoice.customer_id,
        customer_no: customer?.customer_no ?? '',
        name: customer?.legal_name_ar ?? '',
      },
      lines,
      warnings,
    };
  }

  private async assertApprover(
    approverId: string,
    user: AuthenticatedUserContext,
    permission: string,
    branchId: string,
  ): Promise<void> {
    if (approverId === user.claims.sub) {
      throw unprocessable(
        'SAL_APPROVER_MUST_DIFFER',
        'The approval must come from another user.',
      );
    }

    if (
      !(await this.perms.userHas(this.db(), approverId, permission, branchId))
    ) {
      throw unprocessable(
        'SAL_APPROVER_NOT_ALLOWED',
        'The selected approver does not hold the approval permission.',
      );
    }
  }

  private assertRevenueKey(key: string): void {
    if (!(REVENUE_KEYS as readonly string[]).includes(key)) {
      throw badRequest(
        'SAL_REVENUE_KEY_INVALID',
        'Unknown revenue account key.',
        { key },
      );
    }
  }

  private async requireBranch(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<BranchLite> {
    const branch = await db('branches')
      .withSchema(APP)
      .where({ id })
      .select<BranchLite[]>('id', 'name', 'currency_code')
      .first();

    if (!branch) throw notFound('BRANCH_NOT_FOUND', 'Branch was not found.');

    return branch;
  }

  /* the customer's pre-approved exemption is used only when it fits this branch */
  private async pickExemption(
    db: Knex | Knex.Transaction,
    requested: string | undefined,
    customer: SalCustomerRow,
    branchId: string,
  ): Promise<string | null> {
    if (requested) return requested;
    if (!customer.tax_exemption_id) return null;

    const row = await db('tax_invoice_exemptions')
      .withSchema(APP)
      .where({
        id: customer.tax_exemption_id,
        branch_id: branchId,
        status: 'approved',
      })
      .select<{ id: string }[]>('id')
      .first();

    return row?.id ?? null;
  }

  async prepareLines(
    db: Knex | Knex.Transaction,
    customerId: string,
    lines: {
      item_id?: string;
      description?: string;
      qty: number | string;
      free_qty?: number | string;
      unit_price?: number | string;
      discount_amount?: number | string;
      tax_group_code?: string;
      source_document_line_id?: string;
    }[],
    date: string,
  ): Promise<{ lines: PreparedLine[]; warnings: string[] }> {
    const itemIds = [
      ...new Set(lines.flatMap((line) => (line.item_id ? [line.item_id] : []))),
    ];
    const items = new Map<string, ItemLite>();

    if (itemIds.length > 0) {
      const rows = await db('mnu_items')
        .withSchema(APP)
        .whereIn('id', itemIds)
        .select<ItemLite[]>(
          'id',
          'name',
          'base_price',
          'status',
          'is_open_price',
        );

      for (const row of rows) items.set(row.id, row);
    }

    const prepared: PreparedLine[] = [];
    const warnings: string[] = [];

    for (const [index, line] of lines.entries()) {
      const lineNo = index + 1;
      const item = line.item_id ? items.get(line.item_id) : undefined;

      if (line.item_id && !item) {
        throw unprocessable(
          'SAL_ITEM_NOT_FOUND',
          `Line ${lineNo}: menu item was not found.`,
          {
            line_no: lineNo,
          },
        );
      }

      if (item && item.status !== 'active') {
        throw unprocessable(
          'SAL_ITEM_NOT_ACTIVE',
          `Line ${lineNo}: the item is not active.`,
          {
            line_no: lineNo,
          },
        );
      }

      if (!item && !line.description?.trim()) {
        throw unprocessable(
          'SAL_LINE_NEEDS_ITEM_OR_DESCRIPTION',
          `Line ${lineNo}: choose an item or enter a description.`,
          { line_no: lineNo },
        );
      }

      const qty = dec(line.qty);

      if (qty.lte(0)) {
        throw unprocessable(
          'SAL_LINE_QTY_INVALID',
          `Line ${lineNo}: quantity must be positive.`,
          {
            line_no: lineNo,
          },
        );
      }

      if (dec(line.free_qty ?? 0).lt(0)) {
        throw unprocessable(
          'SAL_LINE_FREE_QTY_INVALID',
          `Line ${lineNo}: free quantity cannot be negative.`,
          { line_no: lineNo },
        );
      }

      if (dec(line.free_qty ?? 0).gt(0) && !item) {
        throw unprocessable(
          'SAL_FREE_QTY_NEEDS_ITEM',
          `Line ${lineNo}: free goods need a menu item.`,
          { line_no: lineNo },
        );
      }

      let unit: string;
      let source: PreparedLine['price_source'] = 'manual';
      let agreementId: string | null = null;

      if (line.unit_price !== undefined) {
        unit = s4(line.unit_price);
      } else if (item && !item.is_open_price) {
        const resolved = await this.prices.resolve(
          db,
          customerId,
          item.id,
          date,
        );

        unit = resolved.unit_price;
        source = resolved.source;
        agreementId = resolved.agreement_id;

        if (resolved.warning)
          warnings.push(`Line ${lineNo}: ${resolved.warning}`);
      } else {
        throw unprocessable(
          'SAL_LINE_PRICE_REQUIRED',
          `Line ${lineNo}: a unit price is required.`,
          {
            line_no: lineNo,
          },
        );
      }

      const discount = dec(line.discount_amount ?? 0);

      if (discount.gt(qty.times(unit))) {
        throw unprocessable(
          'SAL_DISCOUNT_TOO_LARGE',
          `Line ${lineNo}: the discount is more than the line value.`,
          { line_no: lineNo },
        );
      }

      prepared.push({
        line_no: lineNo,
        item_id: item?.id ?? null,
        description: line.description?.trim() || item?.name || null,
        qty: s4(qty),
        free_qty: s4(line.free_qty ?? 0),
        unit_price: unit,
        discount_amount: s4(discount),
        tax_group_code: line.tax_group_code?.trim().toUpperCase() ?? null,
        price_source: source,
        price_agreement_id: agreementId,
        source_document_line_id: line.source_document_line_id ?? null,
      });
    }

    return { lines: prepared, warnings };
  }

  /* BR-SAL-03: the only tax calculation is TaxEngineService.compute */
  async computeTax(input: {
    branchId: string;
    channel: string;
    date: string;
    lines: PreparedLine[];
    exemptionId: string | null;
    preview: boolean;
    documentId: string | null;
    actor: string | null;
  }): Promise<ComputeResult> {
    const dto = {
      branch_id: input.branchId,
      channel: input.channel as ComputeTaxDto['channel'],
      transaction_at: `${input.date}T09:00:00Z`,
      exemption_id: input.exemptionId ?? undefined,
      source_document_type: input.preview ? undefined : 'sal_invoice',
      source_document_id: input.preview
        ? undefined
        : (input.documentId ?? undefined),
      lines: input.lines.map((line) => ({
        line_no: line.line_no,
        item_id: line.item_id ?? undefined,
        tax_group_code: line.tax_group_code ?? undefined,
        quantity: Number(line.qty),
        unit_price: Number(line.unit_price),
        discount_amount: Number(line.discount_amount),
      })),
    } satisfies ComputeTaxDto;

    return this.taxEngine.compute(dto, input.actor, { preview: input.preview });
  }

  totalsOf(result: ComputeResult): Totals {
    const subtotal = result.lines.reduce(
      (sum, line) => sum.plus(line.net_amount),
      new Decimal(0),
    );
    const service = dec(result.totals.service_charge);
    const total = dec(result.totals.grand_total);

    /* the 2-decimal rounding of the bill goes with the tax, as in POS */
    return {
      subtotal,
      service,
      tax: total.minus(subtotal).minus(service),
      special: dec(result.totals.special_tax),
      total,
    };
  }

  private headerValues(totals: Totals): Record<string, string> {
    return {
      subtotal_amount: s4(totals.subtotal),
      service_charge_amount: s4(totals.service),
      tax_amount: s4(totals.tax),
      special_tax_amount: s4(totals.special),
      total_amount: s4(totals.total),
    };
  }

  private async insertLines(
    trx: Knex.Transaction,
    invoiceId: string,
    lines: PreparedLine[],
    computed: ComputeResult,
  ): Promise<void> {
    const byNo = new Map(computed.lines.map((line) => [line.line_no, line]));

    await trx('sal_invoice_lines')
      .withSchema(APP)
      .insert(
        lines.map((line) => {
          const c = byNo.get(line.line_no);

          return {
            invoice_id: invoiceId,
            line_no: line.line_no,
            item_id: line.item_id,
            description: line.description,
            qty: line.qty,
            free_qty: line.free_qty,
            unit_price: line.unit_price,
            discount_amount: line.discount_amount,
            line_subtotal: s4(c?.net_amount ?? 0),
            line_service_amount: s4(c?.service_charge_amount ?? 0),
            line_tax_amount: s4(c?.sales_tax_amount ?? 0),
            line_special_tax_amount: s4(c?.special_tax_amount ?? 0),
            special_tax_group_code: c?.special_tax_group_code ?? null,
            line_total: s4(c?.line_total ?? 0),
            tax_group_code: c?.tax_group_code ?? line.tax_group_code,
            tax_rate: c?.rate ?? null,
            price_source: line.price_source,
            price_agreement_id: line.price_agreement_id,
            source_document_line_id: line.source_document_line_id,
          };
        }),
      );
  }

  /* posting recomputed the tax: refresh the stored line amounts */
  private async rewriteLines(
    trx: Knex.Transaction,
    invoiceId: string,
    lines: PreparedLine[],
    computed: ComputeResult,
  ): Promise<void> {
    const byNo = new Map(computed.lines.map((line) => [line.line_no, line]));

    for (const line of lines) {
      const c = byNo.get(line.line_no);

      if (!c) continue;

      await trx('sal_invoice_lines')
        .withSchema(APP)
        .where({ invoice_id: invoiceId, line_no: line.line_no })
        .update({
          line_subtotal: s4(c.net_amount),
          line_service_amount: s4(c.service_charge_amount),
          line_tax_amount: s4(c.sales_tax_amount),
          line_special_tax_amount: s4(c.special_tax_amount),
          special_tax_group_code: c.special_tax_group_code,
          line_total: s4(c.line_total),
          tax_group_code: c.tax_group_code,
          tax_rate: c.rate,
        });
    }
  }
}
