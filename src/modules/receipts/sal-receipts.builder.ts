import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../auth/authorization/permission-check';
import { DatabaseService } from '../../database/database.service';
import { EinvoiceService } from '../einvoicing/einvoice.service';

import {
  baseModel,
  formatDate,
  infoRow,
  salesTotalRows,
  taxRowsFromBreakdown,
} from './receipt-common';
import type { BuildContext } from './receipt-common';
import { dec, fmt, specialLine } from './receipt-money';
import type { ReceiptLine, ReceiptModel } from './receipt.types';

const APP = 'app';

type CtxFor = (branchId: string | null) => Promise<BuildContext>;

interface InvoiceRow {
  id: string;
  branch_id: string;
  invoice_no: string;
  customer_id: string;
  status: string;
  invoice_date: string | Date;
  due_date: string | Date;
  currency_code: string;
  subtotal_amount: string;
  service_charge_amount: string;
  tax_amount: string;
  special_tax_amount: string;
  total_amount: string;
  paid_amount: string;
  credited_amount: string;
  written_off_amount: string;
  tax_calculation_log_id: string | null;
}

interface InvoiceLineRow {
  id: string;
  line_no: number;
  description: string | null;
  qty: string;
  unit_price: string;
  discount_amount: string;
  line_subtotal: string;
  line_service_amount: string;
  line_tax_amount: string;
  line_special_tax_amount: string;
  tax_rate: string | null;
}

interface CreditNoteRow {
  id: string;
  branch_id: string;
  credit_note_no: string;
  invoice_id: string;
  customer_id: string;
  credit_date: string | Date;
  reason: string | null;
  status: string;
  currency_code: string;
  subtotal_amount: string;
  service_charge_amount: string;
  tax_amount: string;
  special_tax_amount: string;
  total_amount: string;
}

interface CreditNoteLineRow {
  invoice_line_id: string;
  qty: string;
  unit_price: string;
  line_amount: string;
  line_service_amount: string;
  line_tax_amount: string;
  line_special_tax_amount: string;
}

interface VoucherRow {
  id: string;
  branch_id: string;
  voucher_no: string;
  customer_id: string;
  voucher_date: string | Date;
  amount: string;
  currency_code: string;
  payment_method: string;
  status: string;
  reference: string | null;
  notes: string | null;
}

interface CustomerRow {
  legal_name_ar: string;
  legal_name_en: string | null;
  tax_registration_no: string | null;
}

interface LogRow {
  response_payload: {
    totals?: { sales_tax?: string; taxable_amount?: string };
    breakdown?: unknown;
  };
}

/* a document line price: with tax-inclusive prices the net unit price is printed */
function salLine(
  l: {
    description: string | null;
    qty: string;
    unit_price: string;
    discount: string;
    net: string;
    special: string;
  },
  decimals: number,
): ReceiptLine {
  const qty = dec(l.qty);
  const net = dec(l.net);
  const gross = qty.times(l.unit_price).minus(l.discount);
  const inclusive = gross.gt(0) && !gross.minus(net).abs().lt('0.0001');
  const toNet = inclusive ? net.dividedBy(gross) : new Decimal(1);
  const discount = dec(l.discount).times(toNet);
  const unit = inclusive
    ? qty.gt(0)
      ? net.plus(discount).dividedBy(qty)
      : new Decimal(0)
    : dec(l.unit_price);

  return {
    name: l.description ?? '',
    details: [],
    quantity: l.qty,
    unit_price: fmt(unit, decimals),
    discount: discount.gt(0) ? fmt(discount, decimals) : null,
    line_total: fmt(net, decimals),
    special: specialLine(qty, l.special, decimals),
  };
}

function groupTaxByRate(
  lines: { rate: string | null; tax: string }[],
): { rate: Decimal.Value; amount: Decimal.Value }[] {
  const byRate = new Map<string, Decimal>();

  for (const l of lines) {
    const key = dec(l.rate).toFixed(4);

    byRate.set(key, (byRate.get(key) ?? new Decimal(0)).plus(dec(l.tax)));
  }

  return [...byRate.entries()]
    .sort((a, b) => dec(b[0]).comparedTo(a[0]))
    .map(([rate, amount]) => ({ rate, amount }));
}

/*
 * X5 - sales module documents (invoice, credit note, receipt voucher) as the
 * shared receipt model. Figures come from the stored lines / header and the
 * tax_calculation_log of the invoice; nothing is recalculated.
 */
@Injectable()
export class SalReceiptsBuilder {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly einvoice: EinvoiceService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private guard(
    user: AuthenticatedUserContext,
    scope: DataScope,
    permission: string,
    branchId: string,
  ): void {
    assertBranchInScope(scope, branchId);

    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        permission,
        branchId,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot view this document.',
      });
    }
  }

  private async customer(id: string): Promise<CustomerRow | undefined> {
    const row = await this.db()('sal_customers')
      .withSchema(APP)
      .where({ id })
      .select<CustomerRow[]>(
        'legal_name_ar',
        'legal_name_en',
        'tax_registration_no',
      )
      .first();

    return row;
  }

  private customerName(
    c: CustomerRow | undefined,
    ctx: BuildContext,
  ): string | null {
    if (!c) return null;

    return ctx.lang === 'en'
      ? (c.legal_name_en ?? c.legal_name_ar)
      : c.legal_name_ar;
  }

  private async branchName(branchId: string): Promise<string | null> {
    const row = await this.db()('branches')
      .withSchema(APP)
      .where({ id: branchId })
      .select<{ name: string }[]>('name')
      .first();

    return row?.name ?? null;
  }

  async invoice(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ctxFor: CtxFor,
  ): Promise<{ model: ReceiptModel; branchId: string }> {
    const invoice = await this.db()('sal_invoices')
      .withSchema(APP)
      .where({ id })
      .select<InvoiceRow[]>('*')
      .first();

    if (!invoice) {
      throw new NotFoundException({
        code: 'SAL_INVOICE_NOT_FOUND',
        message: 'Invoice was not found.',
      });
    }

    this.guard(user, scope, 'sal.invoice.view', invoice.branch_id);

    const lines = await this.db()('sal_invoice_lines')
      .withSchema(APP)
      .where({ invoice_id: invoice.id })
      .orderBy('line_no')
      .select<InvoiceLineRow[]>('*');
    const ctx = await ctxFor(invoice.branch_id);
    const { labels, lang, settings } = ctx;
    const model = baseModel(
      ctx,
      'sal_invoice',
      invoice.id,
      invoice.invoice_no,
      invoice.currency_code,
      {
        customerFacing: true,
        branchName: await this.branchName(invoice.branch_id),
      },
    );
    const d = model.decimals;
    const customer = await this.customer(invoice.customer_id);
    const log = invoice.tax_calculation_log_id
      ? await this.db()('tax_calculation_log')
          .withSchema(APP)
          .where({ id: invoice.tax_calculation_log_id })
          .select<LogRow[]>('response_payload')
          .first()
      : undefined;
    const printed = lines.map((l) =>
      salLine(
        {
          description: l.description,
          qty: l.qty,
          unit_price: l.unit_price,
          discount: l.discount_amount,
          net: l.line_subtotal,
          special: l.line_special_tax_amount,
        },
        d,
      ),
    );
    const net = lines.reduce(
      (s, l) => s.plus(dec(l.line_subtotal)),
      new Decimal(0),
    );
    const discount = printed.reduce(
      (s, l) => s.plus(dec(l.discount)),
      new Decimal(0),
    );
    const qty = lines.reduce((s, l) => s.plus(dec(l.qty)), new Decimal(0));
    const logged = log?.response_payload;
    const salesTax = lines.reduce(
      (s, l) => s.plus(dec(l.line_tax_amount)),
      new Decimal(0),
    );
    const taxRows = logged?.breakdown
      ? taxRowsFromBreakdown(logged.breakdown, logged.totals?.sales_tax ?? null)
      : groupTaxByRate(
          lines.map((l) => ({ rate: l.tax_rate, tax: l.line_tax_amount })),
        );
    const balance = dec(invoice.total_amount)
      .minus(invoice.paid_amount)
      .minus(invoice.credited_amount)
      .minus(invoice.written_off_amount);

    model.lines = printed;
    model.legacy_snapshot = logged?.totals?.taxable_amount === undefined;
    model.info = [
      ...infoRow(labels.invoice_date, formatDate(invoice.invoice_date, lang)),
      ...infoRow(labels.due_date, formatDate(invoice.due_date, lang)),
      ...infoRow(labels.customer, this.customerName(customer, ctx)),
      ...infoRow(
        labels.tax_number,
        customer?.tax_registration_no ?? null,
        true,
      ),
    ];
    model.totals = salesTotalRows(
      {
        net,
        discount,
        service_charge: invoice.service_charge_amount,
        special_tax: invoice.special_tax_amount,
        taxable: logged?.totals?.taxable_amount ?? null,
        tax_rows:
          taxRows.length > 0 ? taxRows : [{ rate: '0', amount: salesTax }],
        grand_total: invoice.total_amount,
        grand_label: labels.grand_total,
        items_qty: qty,
      },
      d,
      labels,
    );

    if (dec(invoice.paid_amount).gt(0)) {
      model.payments.push({
        key: 'paid',
        label: labels.paid,
        value: fmt(invoice.paid_amount, d),
        kind: 'money',
      });
    }

    if (invoice.status === 'posted' && balance.gt(0)) {
      model.payments.push({
        key: 'balance',
        label: labels.balance,
        value: fmt(balance, d),
        kind: 'strong',
      });
    }

    if (['draft', 'cancelled', 'reversed'].includes(invoice.status)) {
      model.ribbon = labels.ribbons[invoice.status] ?? null;
    }

    if (settings.show_qr) {
      const view = await this.einvoice.viewFor('sal_invoice', invoice.id);

      if (view.enabled && view.qr_payload) {
        model.qr = {
          payload: view.qr_payload,
          is_placeholder: view.is_placeholder,
        };

        if (view.is_placeholder) model.qr_caption = labels.qr_pending;
      }
    }

    return { model, branchId: invoice.branch_id };
  }

  async creditNote(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ctxFor: CtxFor,
  ): Promise<{ model: ReceiptModel; branchId: string }> {
    const note = await this.db()('sal_credit_notes')
      .withSchema(APP)
      .where({ id })
      .select<CreditNoteRow[]>('*')
      .first();

    if (!note) {
      throw new NotFoundException({
        code: 'SAL_CREDIT_NOTE_NOT_FOUND',
        message: 'Credit note was not found.',
      });
    }

    this.guard(user, scope, 'sal.credit_note.view', note.branch_id);

    const noteLines = await this.db()('sal_credit_note_lines')
      .withSchema(APP)
      .where({ credit_note_id: note.id })
      .select<CreditNoteLineRow[]>('*');
    const invoice = await this.db()('sal_invoices')
      .withSchema(APP)
      .where({ id: note.invoice_id })
      .select<InvoiceRow[]>('invoice_no', 'invoice_date')
      .first();
    const invLines = await this.db()('sal_invoice_lines')
      .withSchema(APP)
      .where({ invoice_id: note.invoice_id })
      .select<InvoiceLineRow[]>('id', 'description', 'tax_rate');
    const byId = new Map(invLines.map((l) => [l.id, l]));
    const ctx = await ctxFor(note.branch_id);
    const { labels, lang, settings } = ctx;
    const model = baseModel(
      ctx,
      'sal_credit_note',
      note.id,
      note.credit_note_no,
      note.currency_code,
      {
        customerFacing: true,
        branchName: await this.branchName(note.branch_id),
      },
    );
    const d = model.decimals;
    const customer = await this.customer(note.customer_id);
    const printed = noteLines.map((l) =>
      salLine(
        {
          description: byId.get(l.invoice_line_id)?.description ?? '',
          qty: l.qty,
          unit_price: l.unit_price,
          discount: '0',
          net: l.line_amount,
          special: l.line_special_tax_amount,
        },
        d,
      ),
    );
    const net = noteLines.reduce(
      (s, l) => s.plus(dec(l.line_amount)),
      new Decimal(0),
    );
    const qty = noteLines.reduce((s, l) => s.plus(dec(l.qty)), new Decimal(0));
    const special = dec(note.special_tax_amount);
    const service = dec(note.service_charge_amount);
    const taxRows = groupTaxByRate(
      noteLines.map((l) => ({
        rate: byId.get(l.invoice_line_id)?.tax_rate ?? null,
        tax: l.line_tax_amount,
      })),
    );

    model.lines = printed;
    model.info = [
      ...infoRow(labels.document_date, formatDate(note.credit_date, lang)),
      ...infoRow(labels.original_invoice, invoice?.invoice_no ?? null, true),
      ...infoRow(labels.customer, this.customerName(customer, ctx)),
      ...infoRow(
        labels.tax_number,
        customer?.tax_registration_no ?? null,
        true,
      ),
      ...infoRow(labels.reason, note.reason),
    ];
    model.totals = salesTotalRows(
      {
        net,
        discount: 0,
        service_charge: service,
        special_tax: special,
        /* the taxable amount is only certain without a service charge (net + special tax) */
        taxable: service.isZero() ? net.plus(special) : null,
        tax_rows: taxRows,
        grand_total: note.total_amount,
        grand_label: labels.grand_total,
        items_qty: qty,
      },
      d,
      labels,
    );

    if (['draft', 'cancelled'].includes(note.status))
      model.ribbon = labels.ribbons[note.status] ?? null;

    if (settings.show_qr) {
      const view = await this.einvoice.viewFor('sal_credit_note', note.id);

      if (view.enabled && view.qr_payload) {
        model.qr = {
          payload: view.qr_payload,
          is_placeholder: view.is_placeholder,
        };

        if (view.is_placeholder) model.qr_caption = labels.qr_pending;
      }
    }

    return { model, branchId: note.branch_id };
  }

  async receiptVoucher(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ctxFor: CtxFor,
  ): Promise<{ model: ReceiptModel; branchId: string }> {
    const voucher = await this.db()('sal_receipt_vouchers')
      .withSchema(APP)
      .where({ id })
      .select<VoucherRow[]>('*')
      .first();

    if (!voucher) {
      throw new NotFoundException({
        code: 'SAL_VOUCHER_NOT_FOUND',
        message: 'Receipt voucher was not found.',
      });
    }

    this.guard(user, scope, 'sal.receipt_voucher.view', voucher.branch_id);

    const ctx = await ctxFor(voucher.branch_id);
    const { labels, lang } = ctx;
    const model = baseModel(
      ctx,
      'sal_receipt',
      voucher.id,
      voucher.voucher_no,
      voucher.currency_code,
      {
        customerFacing: true,
        branchName: await this.branchName(voucher.branch_id),
      },
    );
    const customer = await this.customer(voucher.customer_id);

    model.info = [
      ...infoRow(labels.document_date, formatDate(voucher.voucher_date, lang)),
      ...infoRow(labels.customer, this.customerName(customer, ctx)),
      ...infoRow(
        labels.method,
        labels.methods[voucher.payment_method] ?? voucher.payment_method,
      ),
      ...infoRow(labels.reference, voucher.reference, true),
    ];
    model.totals = [
      {
        key: 'grand_total',
        label: labels.amount_received,
        value: fmt(voucher.amount, model.decimals),
        kind: 'strong',
      },
    ];

    if (['draft', 'cancelled'].includes(voucher.status))
      model.ribbon = labels.ribbons[voucher.status] ?? null;

    return { model, branchId: voucher.branch_id };
  }
}
