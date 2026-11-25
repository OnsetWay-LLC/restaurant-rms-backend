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
  formatDateTime,
  infoRow,
  paymentRows,
  salesTotalRows,
  taxRowsFromBreakdown,
} from './receipt-common';
import type { BuildContext } from './receipt-common';
import { dec, fmt, specialLine } from './receipt-money';
import type { ReceiptLine, ReceiptModel } from './receipt.types';

const APP = 'app';

type CtxFor = (branchId: string | null) => Promise<BuildContext>;

interface SnapshotTax {
  net_amount: string;
  gross_amount?: string;
  sales_tax_amount: string;
  service_charge_amount: string;
  special_tax_amount?: string;
  taxable_amount?: string;
  rate: string;
}

interface SnapshotLine {
  id: string;
  name: string;
  names?: unknown;
  quantity: string;
  unit_price: string;
  modifiers_total: string;
  discount_amount: string;
  notes: string | null;
  modifiers?: { name: string; names?: unknown }[];
  tax: SnapshotTax | null;
}

interface Snapshot {
  order: {
    daily_no: number;
    order_type: string;
    table_id: string | null;
    customer_id: string | null;
  };
  lines: SnapshotLine[];
  tax: {
    totals: {
      sales_tax: string;
      service_charge: string;
      grand_total: string;
      special_tax?: string;
      taxable_amount?: string;
    };
    breakdown: unknown;
  };
}

interface InvoiceRow {
  id: string;
  order_id: string;
  branch_id: string;
  invoice_no: string;
  issued_at: Date;
  issued_by: string;
  business_date: string;
  currency_code: string;
  grand_total: string;
  tip_total: string;
  status: string;
  snapshot: Snapshot;
}

interface RefundRow {
  id: string;
  refund_no: string;
  order_id: string;
  invoice_id: string;
  branch_id: string;
  method: string;
  amount: string;
  net_amount: string;
  tax_amount: string;
  service_charge_amount: string;
  special_tax_amount: string;
  currency_code: string;
  reason_code: string;
  reason: string | null;
  created_by: string;
  created_at: Date;
}

interface RefundLineRow {
  order_line_id: string;
  quantity: string;
  net_amount: string;
  tax_amount: string;
  service_charge_amount: string;
  special_tax_amount: string;
}

function pickName(names: unknown, fallback: string, lang: string): string {
  if (names !== null && typeof names === 'object') {
    const v = (names as Record<string, unknown>)[lang];

    if (typeof v === 'string' && v.trim() !== '') return v;
  }

  return fallback;
}

/*
 * What the customer paid is split in the net of the line (printed) and the
 * discount; with tax-inclusive prices the shelf price contains the taxes, so
 * the printed unit price is the net one (net + discount) / quantity. With
 * exclusive prices (the usual case) the stored unit price is printed.
 */
function posLine(
  line: SnapshotLine,
  ctx: BuildContext,
  decimals: number,
): ReceiptLine {
  const tax = line.tax;
  const qty = dec(line.quantity);
  const net = dec(tax?.net_amount);
  const gross = dec(tax?.gross_amount ?? net);
  const inclusive =
    tax !== null && !gross.minus(net).abs().lt('0.0001') && gross.gt(0);
  const toNet =
    inclusive && gross.gt(0) ? net.dividedBy(gross) : new Decimal(1);
  const discount = dec(line.discount_amount).times(toNet);
  const unit = inclusive
    ? qty.gt(0)
      ? net.plus(discount).dividedBy(qty)
      : new Decimal(0)
    : dec(line.unit_price).plus(line.modifiers_total);
  const details: string[] = [];

  for (const m of line.modifiers ?? [])
    details.push(`+ ${pickName(m.names, m.name, ctx.lang)}`);

  if (line.notes) details.push(line.notes);

  return {
    name: pickName(line.names, line.name, ctx.lang),
    details,
    quantity: line.quantity,
    unit_price: fmt(unit, decimals),
    discount: discount.gt(0) ? fmt(discount, decimals) : null,
    line_total: fmt(net, decimals),
    special: specialLine(qty, tax?.special_tax_amount, decimals),
  };
}

/*
 * X5 - POS invoice / refund as the shared receipt model. Everything printed
 * is read from what the invoice froze (snapshot.lines[].tax and
 * snapshot.tax.totals, the very figures of the tax_calculation_log); nothing
 * is recalculated here.
 */
@Injectable()
export class PosReceiptsBuilder {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly einvoice: EinvoiceService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private async userName(id: string | null): Promise<string | null> {
    if (!id) return null;

    const row = await this.db()('sec_users')
      .withSchema(APP)
      .where({ id })
      .select<{ full_name: string }[]>('full_name')
      .first();

    return row?.full_name ?? null;
  }

  async invoice(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ctxFor: CtxFor,
    needsReprintRight: (branchId: string) => boolean,
  ): Promise<{ model: ReceiptModel; branchId: string }> {
    const invoice = await this.db()('pos_invoices')
      .withSchema(APP)
      .where({ id })
      .select<InvoiceRow[]>('*')
      .first();

    if (!invoice) {
      throw new NotFoundException({
        code: 'POS_INVOICE_NOT_FOUND',
        message: 'Invoice was not found.',
      });
    }

    assertBranchInScope(scope, invoice.branch_id);

    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        'pos.invoice.view',
        invoice.branch_id,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot view invoices in this branch.',
      });
    }

    if (
      needsReprintRight(invoice.branch_id) &&
      !hasPermissionForBranch(
        user.authorization.assignments,
        'pos.invoice.reprint',
        invoice.branch_id,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot reprint invoices in this branch.',
      });
    }

    const ctx = await ctxFor(invoice.branch_id);
    const { labels, lang, settings } = ctx;
    const model = baseModel(
      ctx,
      'pos_invoice',
      invoice.id,
      invoice.invoice_no,
      invoice.currency_code,
      {
        customerFacing: true,
        branchName: await this.branchName(invoice.branch_id),
      },
    );
    const d = model.decimals;
    const snap = invoice.snapshot;
    const lines = snap.lines.map((line) => posLine(line, ctx, d));
    const totals = snap.tax.totals;
    const legacy = totals.special_tax === undefined;
    const cashier = settings.show_cashier
      ? await this.userName(invoice.issued_by)
      : null;
    const table = snap.order.table_id
      ? await this.db()('tbl_tables')
          .withSchema(APP)
          .where({ id: snap.order.table_id })
          .select<{ code: string }[]>('code')
          .first()
      : undefined;
    const customer = snap.order.customer_id
      ? await this.db()('crm_customers')
          .withSchema(APP)
          .where({ id: snap.order.customer_id })
          .select<{ name: string }[]>('name')
          .first()
      : undefined;
    const paid = await this.db()('pos_payments')
      .withSchema(APP)
      .where({ order_id: invoice.order_id, status: 'completed' })
      .orderBy('created_at')
      .select<
        {
          method: string;
          amount: string;
          tendered: string | null;
          change_given: string;
          tip_amount: string;
        }[]
      >('method', 'amount', 'tendered', 'change_given', 'tip_amount');
    const net = lines.reduce(
      (s, l) => s.plus(dec(l.line_total)),
      new Decimal(0),
    );
    const discount = lines.reduce(
      (s, l) => s.plus(dec(l.discount)),
      new Decimal(0),
    );
    const qty = snap.lines.reduce(
      (s, l) => s.plus(dec(l.quantity)),
      new Decimal(0),
    );

    model.legacy_snapshot = legacy;
    model.lines = lines;
    model.info = [
      ...infoRow(
        labels.invoice_date,
        formatDateTime(invoice.issued_at, ctx.branding.timezone, lang),
      ),
      ...infoRow(labels.cashier, cashier),
      ...infoRow(labels.order_no, String(snap.order.daily_no), true),
      ...infoRow(
        labels.order_type,
        labels.order_types[snap.order.order_type] ?? snap.order.order_type,
      ),
      ...infoRow(labels.table, table?.code ?? null),
      ...infoRow(labels.customer, customer?.name ?? null),
      ...(settings.show_printed_at
        ? infoRow(
            labels.printed_at,
            formatDateTime(ctx.printedAt, ctx.branding.timezone, lang),
          )
        : []),
    ];
    model.totals = salesTotalRows(
      {
        net,
        discount,
        service_charge: totals.service_charge,
        special_tax: totals.special_tax ?? '0',
        taxable: totals.taxable_amount ?? null,
        tax_rows: taxRowsFromBreakdown(snap.tax.breakdown, totals.sales_tax),
        grand_total: totals.grand_total,
        grand_label: labels.grand_total,
        items_qty: qty,
      },
      d,
      labels,
    );
    model.payments = paymentRows(
      paid.map((p) => ({
        method: p.method,
        amount: p.amount,
        tendered: p.tendered,
        change: p.change_given,
        tip: p.tip_amount,
      })),
      d,
      labels,
    );

    if (settings.show_qr) {
      const view = await this.einvoice.viewFor('pos_invoice', invoice.id);

      if (view.enabled && view.qr_payload) {
        model.qr = {
          payload: view.qr_payload,
          is_placeholder: view.is_placeholder,
        };

        if (view.is_placeholder) model.qr_caption = labels.qr_pending;
      }
    }

    if (invoice.status === 'refunded') model.ribbon = labels.ribbons.refunded;

    return { model, branchId: invoice.branch_id };
  }

  async refund(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ctxFor: CtxFor,
  ): Promise<{ model: ReceiptModel; branchId: string }> {
    const refund = await this.db()('pos_refunds')
      .withSchema(APP)
      .where({ id })
      .select<RefundRow[]>('*')
      .first();

    if (!refund) {
      throw new NotFoundException({
        code: 'POS_REFUND_NOT_FOUND',
        message: 'Refund was not found.',
      });
    }

    assertBranchInScope(scope, refund.branch_id);

    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        'pos.invoice.view',
        refund.branch_id,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot view refunds in this branch.',
      });
    }

    const invoice = await this.db()('pos_invoices')
      .withSchema(APP)
      .where({ id: refund.invoice_id })
      .select<InvoiceRow[]>('*')
      .first();

    if (!invoice) {
      throw new NotFoundException({
        code: 'POS_INVOICE_NOT_FOUND',
        message: 'Invoice was not found.',
      });
    }

    const refundLines = await this.db()('pos_refund_lines')
      .withSchema(APP)
      .where({ refund_id: refund.id })
      .select<RefundLineRow[]>('*');
    const ctx = await ctxFor(refund.branch_id);
    const { labels, lang, settings } = ctx;
    const model = baseModel(
      ctx,
      'pos_refund',
      refund.id,
      refund.refund_no,
      refund.currency_code,
      {
        customerFacing: true,
        branchName: await this.branchName(refund.branch_id),
      },
    );
    const d = model.decimals;
    const original = new Map(invoice.snapshot.lines.map((l) => [l.id, l]));
    const rateRows = new Map<string, Decimal>();
    let taxable: Decimal | null = new Decimal(0);
    let qty = new Decimal(0);
    const lines: ReceiptLine[] = [];

    for (const rl of refundLines) {
      const src = original.get(rl.order_line_id);
      const q = dec(rl.quantity);
      const srcQty = dec(src?.quantity);

      qty = qty.plus(q);
      lines.push({
        name: src ? pickName(src.names, src.name, lang) : '',
        details: [],
        quantity: rl.quantity,
        unit_price: src
          ? fmt(dec(src.unit_price).plus(src.modifiers_total), d)
          : null,
        discount: null,
        line_total: fmt(rl.net_amount, d),
        special: specialLine(q, rl.special_tax_amount, d),
      });

      const rate = dec(src?.tax?.rate).toFixed(4);

      rateRows.set(
        rate,
        (rateRows.get(rate) ?? new Decimal(0)).plus(rl.tax_amount),
      );

      if (src?.tax?.taxable_amount !== undefined && srcQty.gt(0)) {
        taxable = (taxable ?? new Decimal(0)).plus(
          dec(src.tax.taxable_amount).times(q).dividedBy(srcQty),
        );
      } else {
        taxable = null;
      }
    }

    const taxRows =
      rateRows.size === 1
        ? [{ rate: [...rateRows.keys()][0], amount: refund.tax_amount }]
        : [...rateRows.entries()].map(([rate, amount]) => ({ rate, amount }));
    const cashier = settings.show_cashier
      ? await this.userName(refund.created_by)
      : null;
    const net = refundLines.reduce(
      (s, l) => s.plus(dec(l.net_amount)),
      new Decimal(0),
    );

    model.lines = lines;
    model.info = [
      ...infoRow(
        labels.document_date,
        formatDateTime(refund.created_at, ctx.branding.timezone, lang),
      ),
      ...infoRow(labels.cashier, cashier),
      ...infoRow(labels.original_invoice, invoice.invoice_no, true),
      ...infoRow(labels.method, labels.methods[refund.method] ?? refund.method),
      ...infoRow(labels.reason, refund.reason ?? refund.reason_code),
      ...(settings.show_printed_at
        ? infoRow(
            labels.printed_at,
            formatDateTime(ctx.printedAt, ctx.branding.timezone, lang),
          )
        : []),
    ];
    model.totals = salesTotalRows(
      {
        net,
        discount: 0,
        service_charge: refund.service_charge_amount,
        special_tax: refund.special_tax_amount,
        taxable: taxable === null ? null : taxable.toDecimalPlaces(4),
        tax_rows: taxRows,
        grand_total: refund.amount,
        grand_label: labels.refund_total,
        items_qty: qty,
      },
      d,
      labels,
    );

    if (settings.show_qr) {
      const view = await this.einvoice.viewFor('pos_refund', refund.id);

      if (view.enabled && view.qr_payload) {
        model.qr = {
          payload: view.qr_payload,
          is_placeholder: view.is_placeholder,
        };

        if (view.is_placeholder) model.qr_caption = labels.qr_pending;
      }
    }

    return { model, branchId: refund.branch_id };
  }

  private async branchName(branchId: string): Promise<string | null> {
    const row = await this.db()('branches')
      .withSchema(APP)
      .where({ id: branchId })
      .select<{ name: string }[]>('name')
      .first();

    return row?.name ?? null;
  }
}
