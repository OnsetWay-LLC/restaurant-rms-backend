import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

import { DatabaseService } from '../../../database/database.service';

export interface SupplierScore {
  supplier_id: string;
  supplier_name: string;
  period_from: string;
  period_to: string;
  receipts: number;
  on_time_pct: string | null;
  reject_pct: string | null;
  price_adherence_pct: string | null;
  return_pct: string | null;
  score: string | null;
  grade: 'A' | 'B' | 'C' | 'D' | null;
}

/* weights of the score (sum 100) */
export const SCORE_WEIGHTS = {
  on_time: 40,
  quality: 30,
  price: 20,
  returns: 10,
} as const;

export function gradeOf(score: Decimal): 'A' | 'B' | 'C' | 'D' {
  if (score.gte(90)) return 'A';
  if (score.gte(75)) return 'B';
  if (score.gte(60)) return 'C';

  return 'D';
}

/*
 * Pure: the weighted score from the four rates (each 0..100 or null when
 * there is no data). Missing rates are left out and the rest re-weighted.
 */
export function computeScore(rates: {
  on_time: Decimal | null;
  quality: Decimal | null;
  price: Decimal | null;
  returns: Decimal | null;
}): Decimal | null {
  let weighted = new Decimal(0);
  let weights = 0;

  for (const key of Object.keys(
    SCORE_WEIGHTS,
  ) as (keyof typeof SCORE_WEIGHTS)[]) {
    const value = rates[key];

    if (value === null) continue;

    weighted = weighted.plus(value.times(SCORE_WEIGHTS[key]));
    weights += SCORE_WEIGHTS[key];
  }

  if (weights === 0) return null;

  return weighted.dividedBy(weights).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

const pct = (part: Decimal, whole: Decimal): Decimal | null =>
  whole.isZero()
    ? null
    : part
        .dividedBy(whole)
        .times(100)
        .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

interface Raw {
  supplier_id: string;
  supplier_name: string;
  receipts: string;
  dated_receipts: string;
  on_time_receipts: string;
  qty_received: string;
  qty_rejected: string;
  matched_lines: string;
  checked_lines: string;
  receipt_value: string;
  return_value: string;
}

/*
 * FR-PUR-003 — supplier scoring, computed from the documents (no manual
 * entry): on-time delivery, quality (rejects), price adherence (invoice
 * lines that matched the order price) and returns.
 */
@Injectable()
export class SupplierScoringService {
  constructor(private readonly databaseService: DatabaseService) {}

  async scores(
    from: string,
    to: string,
    supplierId?: string,
  ): Promise<SupplierScore[]> {
    const result = await this.databaseService
      .getConnection()
      .raw<{ rows: Raw[] }>(
        `
      SELECT s.id AS supplier_id, s.name AS supplier_name,
        COALESCE(r.receipts, 0) AS receipts,
        COALESCE(r.dated_receipts, 0) AS dated_receipts,
        COALESCE(r.on_time_receipts, 0) AS on_time_receipts,
        COALESCE(r.qty_received, 0) AS qty_received,
        COALESCE(r.qty_rejected, 0) AS qty_rejected,
        COALESCE(m.matched_lines, 0) AS matched_lines,
        COALESCE(m.checked_lines, 0) AS checked_lines,
        COALESCE(r.receipt_value, 0) AS receipt_value,
        COALESCE(rt.return_value, 0) AS return_value
      FROM app.pur_suppliers s
      LEFT JOIN (
        SELECT g.supplier_id,
          COUNT(DISTINCT g.id) AS receipts,
          COUNT(DISTINCT g.id) FILTER (WHERE o.expected_date IS NOT NULL) AS dated_receipts,
          COUNT(DISTINCT g.id) FILTER (
            WHERE o.expected_date IS NOT NULL AND g.receipt_date <= o.expected_date) AS on_time_receipts,
          SUM(l.qty_received) AS qty_received,
          SUM(l.qty_rejected) AS qty_rejected,
          SUM(COALESCE(l.total_cost, 0)) AS receipt_value
        FROM app.pur_goods_receipts g
        JOIN app.pur_goods_receipt_lines l ON l.receipt_id = g.id
        LEFT JOIN app.pur_purchase_orders o ON o.id = g.order_id
        WHERE g.status = 'posted' AND g.receipt_date BETWEEN ? AND ?
        GROUP BY g.supplier_id
      ) r ON r.supplier_id = s.id
      LEFT JOIN (
        SELECT i.supplier_id,
          COUNT(*) AS checked_lines,
          COUNT(*) FILTER (WHERE mr.status = 'matched') AS matched_lines
        FROM app.pur_invoices i
        JOIN app.pur_match_results mr ON mr.invoice_id = i.id
        WHERE i.status = 'posted' AND i.invoice_date BETWEEN ? AND ?
        GROUP BY i.supplier_id
      ) m ON m.supplier_id = s.id
      LEFT JOIN (
        SELECT supplier_id, SUM(subtotal) AS return_value
        FROM app.pur_returns
        WHERE status = 'posted' AND return_date BETWEEN ? AND ?
        GROUP BY supplier_id
      ) rt ON rt.supplier_id = s.id
      WHERE (?::uuid IS NULL OR s.id = ?::uuid)
        AND (COALESCE(r.receipts, 0) > 0 OR COALESCE(m.checked_lines, 0) > 0 OR ?::uuid IS NOT NULL)
      ORDER BY s.name
      `,
        [
          from,
          to,
          from,
          to,
          from,
          to,
          supplierId ?? null,
          supplierId ?? null,
          supplierId ?? null,
        ],
      );

    return result.rows.map((row) => {
      const received = new Decimal(row.qty_received);
      const rejected = new Decimal(row.qty_rejected);
      const onTime = pct(
        new Decimal(row.on_time_receipts),
        new Decimal(row.dated_receipts),
      );
      const rejectPct = pct(rejected, received.plus(rejected));
      const priceAdherence = pct(
        new Decimal(row.matched_lines),
        new Decimal(row.checked_lines),
      );
      const returnPct = pct(
        new Decimal(row.return_value),
        new Decimal(row.receipt_value),
      );
      const score = computeScore({
        on_time: onTime,
        quality: rejectPct === null ? null : new Decimal(100).minus(rejectPct),
        price: priceAdherence,
        returns:
          returnPct === null
            ? null
            : Decimal.max(0, new Decimal(100).minus(returnPct)),
      });

      return {
        supplier_id: row.supplier_id,
        supplier_name: row.supplier_name,
        period_from: from,
        period_to: to,
        receipts: Number(row.receipts),
        on_time_pct: onTime?.toFixed(2) ?? null,
        reject_pct: rejectPct?.toFixed(2) ?? null,
        price_adherence_pct: priceAdherence?.toFixed(2) ?? null,
        return_pct: returnPct?.toFixed(2) ?? null,
        score: score?.toFixed(2) ?? null,
        grade: score ? gradeOf(score) : null,
      };
    });
  }
}
