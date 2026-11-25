import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

import { DatabaseService } from '../../../database/database.service';

const APP = 'app';
const LIMIT = 50;
const TOLERANCE = new Decimal('0.01');

export interface IntegrityCheck {
  ok: boolean;
  count: number;
  items: Record<string, unknown>[];
  note?: string;
  /* the check itself could not run (the message says why) */
  error?: string;
}

export interface IntegrityReport {
  ok: boolean;
  checked_at: string;
  checks: Record<string, IntegrityCheck>;
}

type Rows<T> = { rows: T[] };

/*
 * FR-ACC — accounting integrity report. Read-only: it compares the books
 * with the documents and the stock, and lists what does not agree.
 * Every check is independent; one that cannot run reports its error and
 * the others still run.
 */
@Injectable()
export class IntegrityService {
  constructor(private readonly db: DatabaseService) {}

  async run(): Promise<IntegrityReport> {
    const checks: Record<string, IntegrityCheck> = {
      unbalanced_entries: await this.guard(() => this.unbalancedEntries()),
      unposted_values: await this.guard(() => this.unpostedValues()),
      stock_value_vs_ledger: await this.guard(() => this.stockVsLedger(false)),
      party_balances: await this.guard(() => this.partyBalances()),
      grni: {
        ok: true,
        count: 0,
        items: [],
        note: 'GRNI is not enabled.',
      },
      goods_in_transit: await this.guard(() => this.stockVsLedger(true)),
      trial_balance: await this.guard(() => this.trialBalance()),
    };

    return {
      ok: Object.values(checks).every((check) => check.ok),
      checked_at: new Date().toISOString(),
      checks,
    };
  }

  private async guard(
    run: () => Promise<IntegrityCheck>,
  ): Promise<IntegrityCheck> {
    try {
      return await run();
    } catch (error) {
      return {
        ok: false,
        count: 0,
        items: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private raw<T>(sql: string, binds: unknown[] = []): Promise<Rows<T>> {
    return this.db.getConnection().raw(sql, binds as never);
  }

  private result(
    items: Record<string, unknown>[],
    total: number,
  ): IntegrityCheck {
    return { ok: total === 0, count: total, items };
  }

  /* 1) entries whose debit and credit differ */
  private async unbalancedEntries(): Promise<IntegrityCheck> {
    const sql = `
      SELECT e.id AS entry_id, e.entry_number, e.entry_date::text AS entry_date,
             e.total_debit::text AS total_debit, e.total_credit::text AS total_credit,
             COALESCE(l.d, 0)::text AS lines_debit, COALESCE(l.c, 0)::text AS lines_credit
        FROM ${APP}.acc_journal_entries e
        LEFT JOIN (
          SELECT entry_id, SUM(debit) AS d, SUM(credit) AS c
            FROM ${APP}.acc_journal_lines GROUP BY entry_id
        ) l ON l.entry_id = e.id
       WHERE e.status IN ('posted', 'reversed')
         AND (e.total_debit <> e.total_credit
              OR COALESCE(l.d, 0) <> COALESCE(l.c, 0)
              OR COALESCE(l.d, 0) <> e.total_debit)`;
    const rows = await this.raw<Record<string, unknown>>(
      `${sql} ORDER BY e.entry_date DESC LIMIT ${LIMIT}`,
    );
    const total = await this.raw<{ n: string }>(
      `SELECT count(*)::text AS n FROM (${sql}) x`,
    );

    return this.result(rows.rows, Number(total.rows[0]?.n ?? 0));
  }

  /* 2) stock movements / invoices that have a value but no entry */
  private async unpostedValues(): Promise<IntegrityCheck> {
    /*
     * Movements: one entry per movement group. Not expected to have an
     * entry: supplier returns (the return document's entry carries them),
     * shelf moves inside one warehouse, and zero-cost stock.
     */
    const movements = `
      SELECT m.movement_group_id AS ref_id, 'stock_movement' AS kind,
             min(m.movement_type) AS movement_type,
             SUM(ABS(COALESCE(m.total_cost, 0)))::text AS value,
             min(m.created_at)::date::text AS date
        FROM ${APP}.inv_stock_movements m
       WHERE m.movement_group_id IS NOT NULL
         AND COALESCE(m.total_cost, 0) <> 0
         AND m.movement_type NOT IN ('supplier_return')
         AND NOT EXISTS (
           SELECT 1 FROM ${APP}.acc_journal_entries e
            WHERE e.source_module = 'INV'
              AND e.source_event_id = m.movement_group_id::text
              AND e.status IN ('posted', 'reversed'))
         AND NOT (m.movement_type = 'transfer' AND (
           SELECT count(DISTINCT x.warehouse_id)
             FROM ${APP}.inv_stock_movements x
            WHERE x.movement_group_id = m.movement_group_id) = 1)
       GROUP BY m.movement_group_id`;
    const invoices = `
      SELECT i.id AS ref_id, 'sales_invoice' AS kind, i.status AS movement_type,
             i.total_amount::text AS value, i.invoice_date::text AS date
        FROM ${APP}.sal_invoices i
       WHERE i.status IN ('posted', 'reversed')
         AND i.total_amount > 0
         AND i.journal_entry_id IS NULL`;
    const union = `${movements} UNION ALL ${invoices}`;
    const rows = await this.raw<Record<string, unknown>>(
      `SELECT * FROM (${union}) u ORDER BY date DESC NULLS LAST LIMIT ${LIMIT}`,
    );
    const total = await this.raw<{ n: string }>(
      `SELECT count(*)::text AS n FROM (${union}) u`,
    );

    return this.result(rows.rows, Number(total.rows[0]?.n ?? 0));
  }

  /*
   * 3 / 6) value of the stock (movements) against the stock accounts of
   * the ledger — for the real warehouses, or for goods in transit.
   */
  private async stockVsLedger(inTransit: boolean): Promise<IntegrityCheck> {
    const keys = inTransit
      ? ['inventory_in_transit']
      : ['inventory_food', 'inventory_beverage', 'inventory_packaging'];
    const stock = await this.raw<{ v: string | null }>(
      `SELECT SUM(CASE WHEN m.qty_signed < 0 THEN -ABS(COALESCE(m.total_cost, 0))
                       ELSE ABS(COALESCE(m.total_cost, 0)) END)::text AS v
         FROM ${APP}.inv_stock_movements m
         JOIN ${APP}.warehouses w ON w.id = m.warehouse_id
        WHERE (w.storage_kind = 'in_transit') = ?`,
      [inTransit],
    );
    const ledger = await this.raw<{ mapping_key: string; v: string | null }>(
      `SELECT am.mapping_key,
              SUM(l.debit - l.credit)::text AS v
         FROM ${APP}.acc_account_mappings am
         JOIN ${APP}.acc_journal_lines l ON l.account_id = am.account_id
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
        WHERE am.mapping_key = ANY (?::text[])
          AND e.status IN ('posted', 'reversed')
        GROUP BY am.mapping_key`,
      [keys],
    );
    /* cost adjustments (free goods on supplier invoices) lower the stock value */
    const adjusted = inTransit
      ? { rows: [{ v: '0' }] }
      : await this.raw<{ v: string | null }>(
          `SELECT COALESCE(SUM(inventory_amount), 0)::text AS v
             FROM ${APP}.inv_cost_adjustments
            WHERE reversed_at IS NULL`,
          [],
        );
    const stockValue = new Decimal(stock.rows[0]?.v ?? 0).minus(
      adjusted.rows[0]?.v ?? 0,
    );
    const ledgerValue = ledger.rows.reduce(
      (sum, row) => sum.plus(row.v ?? 0),
      new Decimal(0),
    );
    const difference = stockValue.minus(ledgerValue);
    const bad = difference.abs().gt(TOLERANCE);

    return {
      ok: !bad,
      count: bad ? 1 : 0,
      items: bad
        ? [
            {
              stock_value: stockValue.toFixed(4),
              ledger_balance: ledgerValue.toFixed(4),
              difference: difference.toFixed(4),
              accounts: ledger.rows.map((row) => ({
                mapping_key: row.mapping_key,
                balance: new Decimal(row.v ?? 0).toFixed(4),
              })),
            },
          ]
        : [],
    };
  }

  /* 4) supplier documents against the supplier accounts of the ledger */
  private async partyBalances(): Promise<IntegrityCheck> {
    /*
     * The ledger credits the supplier when the goods are RECEIVED, the
     * invoices only when they are posted: what was received and is not
     * invoiced yet is expected on the ledger side, and so is a receipt
     * entered straight from the movements screen (no goods receipt, so it
     * can never be invoiced). A supplier has one
     * account per book, so the ledger is summed over all of them.
     */
    const sql = `
      SELECT s.id AS supplier_id, s.code, s.name,
             (COALESCE(inv.t, 0) - COALESCE(pay.t, 0) - COALESCE(cn.t, 0))::text AS documents_balance,
             (COALESCE(unin.t, 0) + COALESCE(direct.t, 0))::text AS received_not_invoiced,
             COALESCE(led.t, 0)::text AS ledger_balance
        FROM ${APP}.pur_suppliers s
        LEFT JOIN (SELECT supplier_id, SUM(total) t FROM ${APP}.pur_invoices
                    WHERE status = 'posted' GROUP BY supplier_id) inv ON inv.supplier_id = s.id
        LEFT JOIN (SELECT i.supplier_id, SUM(p.amount) t
                     FROM ${APP}.pur_invoice_payments p
                     JOIN ${APP}.pur_invoices i ON i.id = p.invoice_id
                    WHERE p.voided_at IS NULL GROUP BY i.supplier_id) pay ON pay.supplier_id = s.id
        LEFT JOIN (SELECT supplier_id, SUM(total) t FROM ${APP}.pur_debit_notes
                    WHERE status = 'posted' GROUP BY supplier_id) cn ON cn.supplier_id = s.id
        LEFT JOIN (SELECT r.supplier_id,
                          SUM(GREATEST(l.qty_received - l.qty_returned - l.qty_invoiced, 0)
                              * l.unit_cost) t
                     FROM ${APP}.pur_goods_receipt_lines l
                     JOIN ${APP}.pur_goods_receipts r ON r.id = l.receipt_id
                    WHERE r.status = 'posted' GROUP BY r.supplier_id) unin ON unin.supplier_id = s.id
        LEFT JOIN (SELECT m.supplier_id,
                          SUM(CASE WHEN m.qty_signed < 0
                                   THEN -ABS(COALESCE(m.total_cost, 0))
                                   ELSE ABS(COALESCE(m.total_cost, 0)) END) t
                     FROM ${APP}.inv_stock_movements m
                     LEFT JOIN ${APP}.inv_stock_movements o
                            ON o.id = m.reversed_movement_id
                    WHERE m.movement_type = 'receive'
                      AND m.supplier_id IS NOT NULL
                      AND COALESCE(o.source_type, m.source_type, '') <> 'pur_grn'
                    GROUP BY m.supplier_id) direct ON direct.supplier_id = s.id
        JOIN (SELECT sa.supplier_id, SUM(l.credit - l.debit) t
                FROM ${APP}.acc_supplier_accounts sa
                LEFT JOIN ${APP}.acc_journal_lines l ON l.account_id = sa.account_id
                LEFT JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
               WHERE e.id IS NULL OR e.status IN ('posted', 'reversed')
               GROUP BY sa.supplier_id) led ON led.supplier_id = s.id`;
    const diff = `ABS((COALESCE(inv.t,0) - COALESCE(pay.t,0) - COALESCE(cn.t,0) + COALESCE(unin.t,0) + COALESCE(direct.t,0)) - COALESCE(led.t,0)) > ${TOLERANCE.toString()}`;
    const rows = await this.raw<Record<string, unknown>>(
      `SELECT * FROM (${sql} WHERE ${diff}) x LIMIT ${LIMIT}`,
    );
    const total = await this.raw<{ n: string }>(
      `SELECT count(*)::text AS n FROM (${sql} WHERE ${diff}) x`,
    );

    return {
      ...this.result(rows.rows, Number(total.rows[0]?.n ?? 0)),
      note: 'Suppliers only; customers are not checked yet.',
    };
  }

  /* 7) the trial balance: total debit = total credit */
  private async trialBalance(): Promise<IntegrityCheck> {
    const res = await this.raw<{ d: string | null; c: string | null }>(
      `SELECT SUM(l.debit)::text AS d, SUM(l.credit)::text AS c
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
        WHERE e.status IN ('posted', 'reversed')`,
    );
    const debit = new Decimal(res.rows[0]?.d ?? 0);
    const credit = new Decimal(res.rows[0]?.c ?? 0);
    const bad = debit.minus(credit).abs().gt(TOLERANCE);

    return {
      ok: !bad,
      count: bad ? 1 : 0,
      items: bad
        ? [
            {
              total_debit: debit.toFixed(4),
              total_credit: credit.toFixed(4),
              difference: debit.minus(credit).toFixed(4),
            },
          ]
        : [],
    };
  }
}
