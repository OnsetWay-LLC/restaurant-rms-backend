import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { unprocessable } from '../common/sal-errors';
import { dec, isRealDate, s4, todayYmd } from '../common/sal-money';
import type { PageResult } from '../common/sal-paging';
import { pageOf } from '../common/sal-paging';
import { APP } from '../sales.constants';

import type { AgingQueryDto } from './reports.dto';
import { scopeSql } from './statements.service';

export interface AgingRow {
  customer_id: string;
  customer_no: string;
  customer_name: string;
  currency_code: string;
  not_due: string;
  d0_30: string;
  d31_60: string;
  d61_90: string;
  d90_plus: string;
  total: string;
  unapplied_credit: string;
  net_exposure: string;
}

export interface AgingReport extends PageResult<AgingRow> {
  as_of: string;
  totals: Record<
    string,
    Omit<
      AgingRow,
      'customer_id' | 'customer_no' | 'customer_name' | 'currency_code'
    >
  >;
}

export interface RawAging {
  customer_id: string;
  customer_no: string;
  customer_name: string;
  currency_code: string;
  not_due: string;
  d0_30: string;
  d31_60: string;
  d61_90: string;
  d90_plus: string;
  total: string;
}

export interface CreditRow {
  customer_id: string;
  currency_code: string;
  credit: string;
}

/*
 * FR-SAL-008 — AR aging. A live query over the open invoices (no cache to
 * go stale). Days past due are counted from the due date to as_of; balances
 * are the current ones, so as_of mainly serves forward-looking buckets.
 */
@Injectable()
export class AgingService {
  constructor(private readonly databaseService: DatabaseService) {}

  async report(query: AgingQueryDto, scope: DataScope): Promise<AgingReport> {
    const asOf = query.as_of ?? todayYmd();

    if (!isRealDate(asOf)) {
      throw unprocessable('INVALID_DATE', 'as_of must be a real date.');
    }

    const { page, limit } = pageOf(query);
    const db = this.databaseService.getConnection();
    const bal =
      '(i.total_amount - i.paid_amount - i.credited_amount - i.written_off_amount)';
    const age = '((SELECT d FROM p) - i.due_date)';
    const params: unknown[] = [asOf, asOf];
    const filters: string[] = [];
    const sc = scopeSql('i.branch_id', scope);

    if (query.customer_id) {
      filters.push('AND i.customer_id = CAST(? AS uuid)');
      params.push(query.customer_id);
    }

    if (query.branch_id) {
      filters.push('AND i.branch_id = CAST(? AS uuid)');
      params.push(query.branch_id);
    }

    if (query.currency_code) {
      filters.push('AND i.currency_code = ?');
      params.push(query.currency_code.toUpperCase());
    }

    if (query.collector_id) {
      filters.push(
        'AND COALESCE(i.collector_user_id, c.collector_user_id) = CAST(? AS uuid)',
      );
      params.push(query.collector_id);
    }

    params.push(...sc.params);

    const result = await db.raw<{ rows: RawAging[] }>(
      `
      WITH p AS (SELECT CAST(? AS date) AS d)
      SELECT i.customer_id, c.customer_no, c.legal_name_ar AS customer_name, i.currency_code,
        CAST(COALESCE(SUM(${bal}) FILTER (WHERE ${age} <= 0), 0) AS text) AS not_due,
        CAST(COALESCE(SUM(${bal}) FILTER (WHERE ${age} BETWEEN 1 AND 30), 0) AS text) AS d0_30,
        CAST(COALESCE(SUM(${bal}) FILTER (WHERE ${age} BETWEEN 31 AND 60), 0) AS text) AS d31_60,
        CAST(COALESCE(SUM(${bal}) FILTER (WHERE ${age} BETWEEN 61 AND 90), 0) AS text) AS d61_90,
        CAST(COALESCE(SUM(${bal}) FILTER (WHERE ${age} > 90), 0) AS text) AS d90_plus,
        CAST(COALESCE(SUM(${bal}), 0) AS text) AS total
        FROM ${APP}.sal_invoices i
        JOIN ${APP}.sal_customers c ON c.id = i.customer_id
       WHERE i.status = 'posted' AND i.invoice_date <= CAST(? AS date)
         AND ${bal} > 0
         ${filters.join('\n         ')}${sc.sql}
       GROUP BY i.customer_id, c.customer_no, c.legal_name_ar, i.currency_code
       ORDER BY SUM(${bal}) DESC, c.customer_no ASC
      `,
      params as Knex.RawBinding[],
    );
    const all = result.rows;
    const slice = all.slice((page - 1) * limit, page * limit);
    const credits = await this.credits(slice.map((r) => r.customer_id));
    const items: AgingRow[] = slice.map((r) => {
      const credit = dec(credits.get(`${r.customer_id}|${r.currency_code}`));

      return {
        ...r,
        unapplied_credit: s4(credit),
        net_exposure: s4(dec(r.total).minus(credit)),
      };
    });
    const totals: AgingReport['totals'] = {};
    const sums = new Map<string, Record<string, Decimal>>();

    for (const r of all) {
      const t = sums.get(r.currency_code) ?? {
        not_due: new Decimal(0),
        d0_30: new Decimal(0),
        d31_60: new Decimal(0),
        d61_90: new Decimal(0),
        d90_plus: new Decimal(0),
        total: new Decimal(0),
      };

      t.not_due = t.not_due.plus(r.not_due);
      t.d0_30 = t.d0_30.plus(r.d0_30);
      t.d31_60 = t.d31_60.plus(r.d31_60);
      t.d61_90 = t.d61_90.plus(r.d61_90);
      t.d90_plus = t.d90_plus.plus(r.d90_plus);
      t.total = t.total.plus(r.total);
      sums.set(r.currency_code, t);
    }

    for (const [currency, t] of sums) {
      totals[currency] = {
        not_due: s4(t.not_due),
        d0_30: s4(t.d0_30),
        d31_60: s4(t.d31_60),
        d61_90: s4(t.d61_90),
        d90_plus: s4(t.d90_plus),
        total: s4(t.total),
        unapplied_credit: '0.0000',
        net_exposure: s4(t.total),
      };
    }

    return { items, total: all.length, page, limit, as_of: asOf, totals };
  }

  /* receipts not yet spent + credit notes not yet used, per customer */
  private async credits(customerIds: string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();

    if (customerIds.length === 0) return map;

    const marks = customerIds.map(() => 'CAST(? AS uuid)').join(',');
    const result = await this.databaseService
      .getConnection()
      .raw<{ rows: CreditRow[] }>(
        `
      SELECT x.customer_id, x.currency_code, CAST(SUM(x.amt) AS text) AS credit
        FROM (
          SELECT r.customer_id, r.currency_code,
                 r.amount - COALESCE((SELECT SUM(a.allocated_amount) FROM ${APP}.sal_payment_allocations a
                                       WHERE a.receipt_voucher_id = r.id AND a.voided_at IS NULL), 0) AS amt
            FROM ${APP}.sal_receipt_vouchers r
            JOIN ${APP}.sal_voucher_types t ON t.id = r.voucher_type_id
           WHERE r.status = 'posted' AND r.is_reversal = false AND t.counter_mapping_key = 'accounts_receivable'
          UNION ALL
          SELECT n.customer_id, n.currency_code, n.total_amount - n.applied_amount - n.refunded_amount
            FROM ${APP}.sal_credit_notes n
           WHERE n.status = 'posted'
        ) x
       WHERE x.customer_id IN (${marks})
       GROUP BY x.customer_id, x.currency_code
      `,
        customerIds,
      );

    for (const row of result.rows) {
      map.set(`${row.customer_id}|${row.currency_code}`, row.credit);
    }

    return map;
  }
}
