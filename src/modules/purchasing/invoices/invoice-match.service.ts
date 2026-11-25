import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { PurchaseSettingsService } from '../common/purchase-settings.service';

import { PurchaseInvoicesRepository } from './purchase-invoices.repository';
import type {
  InvoiceOrderLineRow,
  InvoiceReceiptLineRow,
  MatchOutcome,
  PurchaseInvoiceLineRow,
} from './purchase-invoices.types';

const RANK = { matched: 0, within_tolerance: 1, blocked: 2 } as const;

/*
 * PUR — the 3-way match of a supplier invoice: invoice line ⇄ goods
 * receipt line ⇄ order line.
 *  - quantity: the invoiced quantity cannot exceed what was received
 *    (less returns and earlier invoices) by more than qty_tolerance_pct;
 *  - price: the invoice price against the order price (the receipt cost
 *    for a receipt without an order) within price_tolerance_pct.
 * Expense (service) lines are not matched. Nothing is written here: the
 * caller stores the outcome.
 */
@Injectable()
export class InvoiceMatchService {
  constructor(
    private readonly repository: PurchaseInvoicesRepository,
    private readonly settings: PurchaseSettingsService,
  ) {}

  async evaluate(
    db: Knex | Knex.Transaction,
    lines: PurchaseInvoiceLineRow[],
  ): Promise<MatchOutcome> {
    const settings = await this.settings.get();
    const priceTolerance = new Decimal(settings.price_tolerance_pct);
    const qtyTolerance = new Decimal(settings.qty_tolerance_pct);
    const amountTolerance = new Decimal(settings.tolerance_amount);

    const itemLines = lines.filter((line) => line.receipt_line_id);
    const receiptLines = new Map<string, InvoiceReceiptLineRow>(
      (
        await this.repository.findReceiptLines(
          [...new Set(itemLines.map((line) => line.receipt_line_id as string))],
          db,
        )
      ).map((row) => [row.id, row]),
    );
    const orderLines = new Map<string, InvoiceOrderLineRow>(
      (
        await this.repository.findOrderLines(
          [
            ...new Set(
              [...receiptLines.values()]
                .map((row) => row.order_line_id)
                .filter((id): id is string => Boolean(id)),
            ),
          ],
          db,
        )
      ).map((row) => [row.id, row]),
    );

    /* the same receipt line on several invoice lines uses up one pool */
    const used = new Map<string, Decimal>();
    const outcome: MatchOutcome = {
      match_status: 'matched',
      blocked: false,
      results: [],
    };
    let worst: keyof typeof RANK = 'matched';
    let linkedToOrder = false;

    for (const line of itemLines) {
      const receiptLine = receiptLines.get(line.receipt_line_id as string);

      if (!receiptLine) continue;

      const orderLine = receiptLine.order_line_id
        ? orderLines.get(receiptLine.order_line_id)
        : undefined;

      if (orderLine) linkedToOrder = true;

      const invoicedBefore = new Decimal(receiptLine.qty_invoiced);
      const consumed = used.get(receiptLine.id) ?? new Decimal(0);
      const available = new Decimal(receiptLine.qty_received)
        .minus(receiptLine.qty_returned)
        .minus(invoicedBefore)
        .minus(consumed);
      /* the received quantity covers the paid and the free goods */
      const paidQty = new Decimal(line.qty);
      const qty = paidQty.plus(line.free_qty);
      const allowedExcess = available.abs().times(qtyTolerance).dividedBy(100);
      const qtyVariance = qty.minus(available);
      const qtyOk = qtyVariance.lte(allowedExcess);

      used.set(receiptLine.id, consumed.plus(qty));

      const reference = orderLine
        ? new Decimal(orderLine.unit_price)
        : new Decimal(receiptLine.unit_cost);
      const price = new Decimal(line.unit_price);
      const pct = reference.isZero()
        ? new Decimal(price.gt(0) ? 100 : 0)
        : price.minus(reference).dividedBy(reference).times(100);
      const pctRounded = pct.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      /* FR-PUR-011 — within the percentage OR the fixed amount of the line */
      const amountDiff = price.minus(reference).abs().times(paidQty);
      const priceOk =
        pct.abs().lte(priceTolerance) ||
        (amountTolerance.gt(0) && amountDiff.lte(amountTolerance));

      let blockedLine = false;
      const notes: string[] = [];

      if (!qtyOk) {
        blockedLine = true;
        notes.push(
          `Invoiced quantity ${qty.toFixed(4)} exceeds the quantity available to invoice ${available.toFixed(4)}.`,
        );
      }

      if (!priceOk) {
        blockedLine = true;
        notes.push(
          `Price differs from ${orderLine ? 'the order' : 'the receipt'} price by ${pctRounded.toFixed(2)}% (tolerance ${priceTolerance.toFixed(2)}% or ${amountTolerance.toFixed(2)} in value).`,
        );
      }

      const status: 'matched' | 'within_tolerance' | 'blocked' = blockedLine
        ? 'blocked'
        : pct.isZero() && qtyVariance.lte(0)
          ? 'matched'
          : 'within_tolerance';

      if (status === 'within_tolerance' && notes.length === 0) {
        notes.push('Within the configured tolerance.');
      }

      if (RANK[status] > RANK[worst]) worst = status;

      outcome.results.push({
        invoice_line_id: line.id,
        order_line_id: receiptLine.order_line_id,
        receipt_line_id: receiptLine.id,
        qty_ordered: orderLine?.qty_ordered ?? null,
        qty_received: receiptLine.qty_received,
        qty_invoiced_before: invoicedBefore.toFixed(4),
        qty_invoice: qty.toFixed(4),
        order_price: orderLine?.unit_price ?? null,
        receipt_cost: receiptLine.unit_cost,
        invoice_price: price.toFixed(4),
        qty_variance: qtyVariance.toFixed(4),
        price_variance_pct: pctRounded.toFixed(4),
        status,
        message: notes.join(' ') || null,
      });
    }

    outcome.blocked = worst === 'blocked';
    outcome.match_status =
      worst === 'blocked' ? 'blocked' : !linkedToOrder ? 'no_order' : worst;

    return outcome;
  }
}
