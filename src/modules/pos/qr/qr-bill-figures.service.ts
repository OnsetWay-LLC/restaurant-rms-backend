import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

import { DatabaseService } from '../../../database/database.service';
import type { ComputeTaxDto } from '../../tax/dto/compute.dto';
import { TaxEngineService } from '../../tax/tax-engine.service';
import type { ComputeResult } from '../../tax/tax-engine.types';

import { APP } from './qr.constants';

const ZERO = '0.0000';
const money = (v: Decimal.Value | null | undefined): string =>
  new Decimal(v ?? 0).toFixed(4);

export interface BillBreakdownEntry {
  tax_type: string;
  rate: string;
  base: string;
  amount: string;
}

/* the same set of figures for the table bill (T6), the kiosk order (T1) and the tracker (T7) */
export interface BillFigures {
  currency_code: string;
  subtotal: string;
  discount_total: string;
  service_charge: string;
  sales_tax: string;
  special_tax: string;
  tip_total: string;
  price_includes_tax: boolean;
  tax_breakdown: BillBreakdownEntry[];
  total: string;
}

interface OrderLite {
  id: string;
  branch_id: string;
  order_type: string;
  invoice_id: string | null;
  responsible_user_id: string;
  currency_code: string;
}

interface LineLite {
  id: string;
  line_no: number;
  item_id: string;
  name: string;
  names: unknown;
  quantity: string;
  unit_price: string;
  modifiers_total: string;
  discount_amount: string;
  combo_line_id: string | null;
  combo_snapshot: unknown;
}

export interface BillLine {
  id: string;
  name: string;
  names: unknown;
  quantity: string;
  options: string[];
  line_total: string;
  meal: boolean;
}

const emptyFigures = (currency: string): BillFigures => ({
  currency_code: currency,
  subtotal: ZERO,
  discount_total: ZERO,
  service_charge: ZERO,
  sales_tax: ZERO,
  special_tax: ZERO,
  tip_total: ZERO,
  price_includes_tax: false,
  tax_breakdown: [],
  total: ZERO,
});

@Injectable()
export class QrBillFiguresService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly taxEngine: TaxEngineService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /*
   * Before payment the numbers come from the tax engine (preview, nothing is
   * logged); once the order has an invoice they come from the invoice, so the
   * guest sees exactly what was charged.
   */
  async forOrder(orderId: string): Promise<BillFigures | null> {
    const order = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<OrderLite[]>(
        'id',
        'branch_id',
        'order_type',
        'invoice_id',
        'responsible_user_id',
        'currency_code',
      )
      .first();

    if (!order) return null;

    return order.invoice_id
      ? this.fromInvoice(order)
      : this.fromEngine(order, await this.activeLines(order.id));
  }

  /* several orders of one table (the main order and its split orders) added up */
  async forOrders(orderIds: string[], currency: string): Promise<BillFigures> {
    const parts: BillFigures[] = [];

    for (const id of orderIds) {
      const f = await this.forOrder(id);

      if (f) parts.push(f);
    }

    return parts.reduce<BillFigures>(
      (acc, f) => this.add(acc, f),
      emptyFigures(currency),
    );
  }

  private add(a: BillFigures, b: BillFigures): BillFigures {
    const sum = (x: string, y: string) => new Decimal(x).plus(y).toFixed(4);
    const merged = new Map<string, BillBreakdownEntry>();

    for (const e of [...a.tax_breakdown, ...b.tax_breakdown]) {
      const key = `${e.tax_type}|${e.rate}`;
      const prev = merged.get(key);

      merged.set(
        key,
        prev
          ? {
              ...prev,
              base: sum(prev.base, e.base),
              amount: sum(prev.amount, e.amount),
            }
          : { ...e },
      );
    }

    return {
      currency_code: b.currency_code,
      subtotal: sum(a.subtotal, b.subtotal),
      discount_total: sum(a.discount_total, b.discount_total),
      service_charge: sum(a.service_charge, b.service_charge),
      sales_tax: sum(a.sales_tax, b.sales_tax),
      special_tax: sum(a.special_tax, b.special_tax),
      tip_total: sum(a.tip_total, b.tip_total),
      price_includes_tax: a.tax_breakdown.length
        ? a.price_includes_tax
        : b.price_includes_tax,
      tax_breakdown: [...merged.values()],
      total: sum(a.total, b.total),
    };
  }

  private async fromInvoice(order: OrderLite): Promise<BillFigures | null> {
    const inv = await this.db()('pos_invoices')
      .withSchema(APP)
      .where({ id: order.invoice_id })
      .select<
        {
          subtotal: string;
          discount_total: string;
          service_charge: string;
          special_tax: string;
          sales_tax: string;
          tip_total: string;
          grand_total: string;
          tax_calculation_log_id: string | null;
        }[]
      >(
        'subtotal',
        'discount_total',
        'service_charge',
        'special_tax',
        'sales_tax',
        'tip_total',
        'grand_total',
        'tax_calculation_log_id',
      )
      .first();

    if (!inv) return this.fromEngine(order, await this.activeLines(order.id));

    const log = inv.tax_calculation_log_id
      ? await this.db()('tax_calculation_log')
          .withSchema(APP)
          .where({ id: inv.tax_calculation_log_id })
          .select<{ breakdown: unknown; price_includes_tax: string | null }[]>(
            'breakdown',
            this.db().raw(
              "response_payload->>'price_includes_tax' as price_includes_tax",
            ),
          )
          .first()
      : undefined;
    const breakdown = Array.isArray(log?.breakdown)
      ? (log.breakdown as Record<string, unknown>[]).map((b) => ({
          tax_type: String(b.tax_type),
          rate: String(b.rate),
          base: money(b.base as string),
          amount: money(b.amount as string),
        }))
      : [];

    return {
      currency_code: order.currency_code,
      subtotal: money(inv.subtotal),
      discount_total: money(inv.discount_total),
      service_charge: money(inv.service_charge),
      sales_tax: money(inv.sales_tax),
      special_tax: money(inv.special_tax),
      tip_total: money(inv.tip_total),
      price_includes_tax: log?.price_includes_tax === 'true',
      tax_breakdown: breakdown,
      total: money(inv.grand_total),
    };
  }

  private async fromEngine(
    order: OrderLite,
    lines: LineLite[],
  ): Promise<BillFigures> {
    if (lines.length === 0) return emptyFigures(order.currency_code);

    const request = {
      branch_id: order.branch_id,
      channel: order.order_type,
      lines: lines.map((l) => ({
        line_no: l.line_no,
        item_id: l.item_id,
        quantity: Number(l.quantity),
        unit_price:
          Math.round(
            (Number(l.unit_price) + Number(l.modifiers_total)) * 1000,
          ) / 1000,
        discount_amount: Number(l.discount_amount),
      })),
    } as ComputeTaxDto;

    try {
      const r: ComputeResult = await this.taxEngine.compute(
        request,
        order.responsible_user_id,
        { preview: true },
      );
      const discount = lines.reduce(
        (s, l) => s.plus(l.discount_amount),
        new Decimal(0),
      );

      return {
        currency_code: r.currency_code,
        subtotal: money(r.totals.subtotal),
        discount_total: money(discount),
        service_charge: money(r.totals.service_charge),
        sales_tax: money(r.totals.sales_tax),
        special_tax: money(r.totals.special_tax),
        tip_total: money(r.totals.tip),
        price_includes_tax: r.price_includes_tax,
        tax_breakdown: r.breakdown.map((b) => ({
          tax_type: String(b.tax_type),
          rate: String(b.rate),
          base: money(b.base),
          amount: money(b.amount),
        })),
        total: money(r.totals.grand_total),
      };
    } catch {
      /* a tax set-up problem must not break the guest screen: fall back to the plain line sum */
      const sum = lines.reduce(
        (s, l) =>
          s.plus(
            new Decimal(l.unit_price)
              .plus(l.modifiers_total)
              .times(l.quantity)
              .minus(l.discount_amount),
          ),
        new Decimal(0),
      );

      return {
        ...emptyFigures(order.currency_code),
        subtotal: money(sum),
        total: money(sum),
      };
    }
  }

  private async activeLines(orderId: string): Promise<LineLite[]> {
    return this.db()('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: orderId, status: 'active' })
      .orderBy('line_no')
      .select<LineLite[]>(
        'id',
        'line_no',
        'item_id',
        'name',
        'names',
        'quantity',
        'unit_price',
        'modifiers_total',
        'discount_amount',
        'combo_line_id',
        'combo_snapshot',
      );
  }

  /* ---------- T6: the lines of a table bill ---------- */

  async linesOf(orderIds: string[]): Promise<BillLine[]> {
    const out: BillLine[] = [];

    for (const orderId of orderIds) {
      const lines = await this.activeLines(orderId);
      const ids = lines.map((l) => l.id);
      const mods = ids.length
        ? await this.db()('pos_order_line_modifiers')
            .withSchema(APP)
            .whereIn('line_id', ids)
            .select<{ line_id: string; name: string }[]>('line_id', 'name')
        : [];
      const modsOf = (lineId: string) =>
        mods.filter((m) => m.line_id === lineId).map((m) => m.name);
      const total = (l: LineLite) =>
        new Decimal(l.unit_price)
          .plus(l.modifiers_total)
          .times(l.quantity)
          .minus(l.discount_amount);
      const seen = new Set<string>();

      for (const line of lines) {
        if (!line.combo_line_id) {
          out.push({
            id: line.id,
            name: line.name,
            names: line.names,
            quantity: money(line.quantity),
            options: modsOf(line.id),
            line_total: money(total(line)),
            meal: false,
          });
          continue;
        }

        if (seen.has(line.combo_line_id)) continue;

        seen.add(line.combo_line_id);

        const group = lines.filter(
          (l) => l.combo_line_id === line.combo_line_id,
        );
        const carrier = group.find((l) => l.combo_snapshot !== null) ?? line;
        const snap = (carrier.combo_snapshot ?? {}) as {
          name?: string;
          names?: unknown;
          quantity?: string | number;
        };

        out.push({
          id: carrier.id,
          name: snap.name ?? carrier.name,
          names: snap.names ?? carrier.names,
          quantity: money(snap.quantity ?? carrier.quantity),
          options: group.map((l) => l.name),
          line_total: money(
            group.reduce((s, l) => s.plus(total(l)), new Decimal(0)),
          ),
          meal: true,
        });
      }
    }

    return out;
  }

  /* what the table has already paid (completed payments, tips are separate) */
  async paidOf(orderIds: string[]): Promise<string> {
    if (orderIds.length === 0) return ZERO;

    const row = await this.db()('pos_payments')
      .withSchema(APP)
      .whereIn('order_id', orderIds)
      .where({ status: 'completed' })
      .sum<{ s: string | null }[]>({ s: 'amount' })
      .first();

    return money(row?.s);
  }

  /* ---------- T6: GET /public/qr/s/:session/bill ---------- */

  async bill(orderId: string | null) {
    const orderIds = orderId ? await this.tableOrderIds(orderId) : [];
    const head = orderId
      ? await this.db()('pos_orders')
          .withSchema(APP)
          .where({ id: orderId })
          .select<{ currency_code: string }[]>('currency_code')
          .first()
      : undefined;
    const currency = head?.currency_code ?? 'JOD';
    const figures = await this.forOrders(orderIds, currency);
    const [lines, paid, upd] = await Promise.all([
      this.linesOf(orderIds),
      this.paidOf(orderIds),
      orderIds.length
        ? this.db()('pos_orders')
            .withSchema(APP)
            .whereIn('id', orderIds)
            .max<{ m: Date | null }[]>({ m: 'updated_at' })
            .first()
        : Promise.resolve(undefined),
    ]);
    const remaining = Decimal.max(
      new Decimal(figures.total).minus(paid),
      0,
    ).toFixed(4);

    return {
      currency_code: figures.currency_code,
      lines,
      subtotal: figures.subtotal,
      discount_total: figures.discount_total,
      service_charge: figures.service_charge,
      sales_tax: figures.sales_tax,
      special_tax: figures.special_tax,
      tip_total: figures.tip_total,
      price_includes_tax: figures.price_includes_tax,
      tax_breakdown: figures.tax_breakdown.map((b) => ({
        rate: b.rate,
        amount: b.amount,
      })),
      total: figures.total,
      paid_total: paid,
      remaining,
      updated_at: upd?.m ?? new Date(),
    };
  }

  /* the table order plus its split orders (cancelled ones are left out) */
  private async tableOrderIds(orderId: string): Promise<string[]> {
    const kids = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ parent_order_id: orderId })
      .whereNotIn('status', ['cancelled', 'voided', 'merged'])
      .select<{ id: string }[]>('id');

    return [orderId, ...kids.map((k) => k.id)];
  }
}
