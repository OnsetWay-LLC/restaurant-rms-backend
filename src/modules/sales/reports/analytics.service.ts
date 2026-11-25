import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { applyBranchScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { unprocessable } from '../common/sal-errors';
import { daysBetween, dec, isRealDate, s4 } from '../common/sal-money';
import { APP } from '../sales.constants';

import type { AnalyticsQueryDto } from './reports.dto';

export interface CustomerSales {
  customer_id: string;
  customer_no: string;
  customer_name: string;
  invoices: string;
  invoiced: string;
  credited: string;
  net_sales: string;
  open_balance: string;
  dso_days: string | null;
  compare_net_sales?: string;
  change_pct?: string | null;
  declined?: boolean;
}

export interface Analytics {
  date_from: string;
  date_to: string;
  compare_from: string | null;
  compare_to: string | null;
  total_net_sales: string;
  by_customer: CustomerSales[];
  top_customers: CustomerSales[];
  by_branch: { branch_id: string; branch_name: string; net_sales: string }[];
  by_sales_rep: { sales_rep_user_id: string | null; net_sales: string }[];
  declining_customers: CustomerSales[];
}

export interface SumRow {
  customer_id: string;
  customer_no: string;
  customer_name: string;
  invoices: string;
  invoiced: string;
}

export interface CreditedRow {
  customer_id: string;
  credited: string;
}

export interface OpenRow {
  customer_id: string;
  open_balance: string;
}

const DECLINE_PCT = 20;

/*
 * FR-SAL-009 — customer sales analytics. Net sales = posted invoices minus
 * posted credit notes in the period. DSO = open balance / net sales x days of
 * the period. A customer whose net sales fell by 20% or more against the
 * comparison period is flagged.
 */
@Injectable()
export class AnalyticsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async report(query: AnalyticsQueryDto, scope: DataScope): Promise<Analytics> {
    for (const v of [
      query.date_from,
      query.date_to,
      query.compare_from,
      query.compare_to,
    ]) {
      if (v !== undefined && !isRealDate(v)) {
        throw unprocessable('INVALID_DATE', 'A date is not a real date.');
      }
    }

    if (query.date_from > query.date_to) {
      throw unprocessable(
        'RPT_RANGE_INVALID',
        'date_from cannot be after date_to.',
      );
    }

    const hasCompare = !!query.compare_from && !!query.compare_to;

    if (!!query.compare_from !== !!query.compare_to) {
      throw unprocessable(
        'RPT_COMPARE_INCOMPLETE',
        'Send both compare_from and compare_to, or neither.',
      );
    }

    if (hasCompare) {
      const cf = query.compare_from as string;
      const ct = query.compare_to as string;

      if (cf > ct) {
        throw unprocessable(
          'RPT_RANGE_INVALID',
          'compare_from cannot be after compare_to.',
        );
      }

      if (cf <= query.date_to && ct >= query.date_from) {
        throw unprocessable(
          'RPT_COMPARISON_OVERLAP',
          'The comparison period overlaps the main period.',
        );
      }
    }

    const current = await this.perCustomer(
      query.date_from,
      query.date_to,
      query,
      scope,
    );
    const days = Math.max(1, daysBetween(query.date_from, query.date_to) + 1);
    const open = await this.openBalances(scope);
    const previous = hasCompare
      ? await this.perCustomer(
          query.compare_from as string,
          query.compare_to as string,
          query,
          scope,
        )
      : null;
    const byCustomer: CustomerSales[] = [];
    let total = new Decimal(0);

    for (const [id, c] of current) {
      const net = dec(c.invoiced).minus(c.credited);
      const balance = open.get(id) ?? '0';
      const row: CustomerSales = {
        customer_id: id,
        customer_no: c.customer_no,
        customer_name: c.customer_name,
        invoices: c.invoices,
        invoiced: s4(c.invoiced),
        credited: s4(c.credited),
        net_sales: s4(net),
        open_balance: s4(balance),
        dso_days: net.gt(0) ? dec(balance).div(net).mul(days).toFixed(1) : null,
      };

      if (previous) {
        const before = previous.get(id);
        const prevNet = before
          ? dec(before.invoiced).minus(before.credited)
          : new Decimal(0);

        row.compare_net_sales = s4(prevNet);
        row.change_pct = prevNet.gt(0)
          ? net.minus(prevNet).div(prevNet).mul(100).toFixed(2)
          : null;
        row.declined =
          prevNet.gt(0) &&
          net.minus(prevNet).div(prevNet).mul(100).lte(-DECLINE_PCT);
      }

      total = total.plus(net);
      byCustomer.push(row);
    }

    /* customers that sold nothing now but did in the comparison period */
    if (previous) {
      for (const [id, p] of previous) {
        if (current.has(id)) continue;

        const prevNet = dec(p.invoiced).minus(p.credited);

        if (prevNet.lte(0)) continue;

        byCustomer.push({
          customer_id: id,
          customer_no: p.customer_no,
          customer_name: p.customer_name,
          invoices: '0',
          invoiced: '0.0000',
          credited: '0.0000',
          net_sales: '0.0000',
          open_balance: s4(open.get(id) ?? '0'),
          dso_days: null,
          compare_net_sales: s4(prevNet),
          change_pct: '-100.00',
          declined: true,
        });
      }
    }

    byCustomer.sort((a, b) => dec(b.net_sales).comparedTo(a.net_sales));

    return {
      date_from: query.date_from,
      date_to: query.date_to,
      compare_from: query.compare_from ?? null,
      compare_to: query.compare_to ?? null,
      total_net_sales: s4(total),
      by_customer: byCustomer,
      top_customers: byCustomer.slice(0, 10),
      by_branch: await this.byBranch(query, scope),
      by_sales_rep: await this.bySalesRep(query, scope),
      declining_customers: byCustomer.filter((c) => c.declined === true),
    };
  }

  private async perCustomer(
    from: string,
    to: string,
    query: AnalyticsQueryDto,
    scope: DataScope,
  ): Promise<
    Map<
      string,
      {
        customer_no: string;
        customer_name: string;
        invoices: string;
        invoiced: string;
        credited: string;
      }
    >
  > {
    const inv = this.db()('sal_invoices as i')
      .withSchema(APP)
      .join('sal_customers as c', 'c.id', 'i.customer_id')
      .where('i.status', 'posted')
      .andWhere('i.invoice_date', '>=', from)
      .andWhere('i.invoice_date', '<=', to);

    applyBranchScope(inv, 'i.branch_id', scope);

    if (query.branch_id) inv.where('i.branch_id', query.branch_id);
    if (query.sales_rep_id)
      inv.where('c.sales_rep_user_id', query.sales_rep_id);

    const sums = await inv
      .groupBy('i.customer_id', 'c.customer_no', 'c.legal_name_ar')
      .select<SumRow[]>(
        'i.customer_id',
        'c.customer_no',
        'c.legal_name_ar as customer_name',
        this.db().raw('CAST(COUNT(*) AS text) AS invoices'),
        this.db().raw('CAST(SUM(i.total_amount) AS text) AS invoiced'),
      );
    const cn = this.db()('sal_credit_notes as n')
      .withSchema(APP)
      .join('sal_customers as c', 'c.id', 'n.customer_id')
      .where('n.status', 'posted')
      .andWhere('n.credit_date', '>=', from)
      .andWhere('n.credit_date', '<=', to);

    applyBranchScope(cn, 'n.branch_id', scope);

    if (query.branch_id) cn.where('n.branch_id', query.branch_id);
    if (query.sales_rep_id) cn.where('c.sales_rep_user_id', query.sales_rep_id);

    const credits = await cn
      .groupBy('n.customer_id')
      .select<CreditedRow[]>(
        'n.customer_id',
        this.db().raw('CAST(SUM(n.total_amount) AS text) AS credited'),
      );
    const creditOf = new Map(credits.map((r) => [r.customer_id, r.credited]));
    const map = new Map<
      string,
      {
        customer_no: string;
        customer_name: string;
        invoices: string;
        invoiced: string;
        credited: string;
      }
    >();

    for (const r of sums) {
      map.set(r.customer_id, {
        customer_no: r.customer_no,
        customer_name: r.customer_name,
        invoices: r.invoices,
        invoiced: r.invoiced,
        credited: creditOf.get(r.customer_id) ?? '0',
      });
    }

    return map;
  }

  private async openBalances(scope: DataScope): Promise<Map<string, string>> {
    const q = this.db()('sal_invoices as i')
      .withSchema(APP)
      .where('i.status', 'posted')
      .whereRaw(
        'i.total_amount - i.paid_amount - i.credited_amount - i.written_off_amount > 0',
      );

    applyBranchScope(q, 'i.branch_id', scope);

    const rows = await q
      .groupBy('i.customer_id')
      .select<OpenRow[]>(
        'i.customer_id',
        this.db().raw(
          'CAST(SUM(i.total_amount - i.paid_amount - i.credited_amount - i.written_off_amount) AS text) AS open_balance',
        ),
      );

    return new Map(rows.map((r) => [r.customer_id, r.open_balance]));
  }

  private async byBranch(
    query: AnalyticsQueryDto,
    scope: DataScope,
  ): Promise<{ branch_id: string; branch_name: string; net_sales: string }[]> {
    const q = this.db()('sal_invoices as i')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'i.branch_id')
      .join('sal_customers as c', 'c.id', 'i.customer_id')
      .where('i.status', 'posted')
      .andWhere('i.invoice_date', '>=', query.date_from)
      .andWhere('i.invoice_date', '<=', query.date_to);

    applyBranchScope(q, 'i.branch_id', scope);

    if (query.branch_id) q.where('i.branch_id', query.branch_id);
    if (query.sales_rep_id) q.where('c.sales_rep_user_id', query.sales_rep_id);

    const rows = await q
      .groupBy('i.branch_id', 'b.name')
      .orderByRaw('SUM(i.total_amount) DESC')
      .select<{ branch_id: string; branch_name: string; net_sales: string }[]>(
        'i.branch_id',
        'b.name as branch_name',
        this.db().raw('CAST(SUM(i.total_amount) AS text) AS net_sales'),
      );

    return rows.map((r) => ({ ...r, net_sales: s4(r.net_sales) }));
  }

  private async bySalesRep(
    query: AnalyticsQueryDto,
    scope: DataScope,
  ): Promise<{ sales_rep_user_id: string | null; net_sales: string }[]> {
    const q = this.db()('sal_invoices as i')
      .withSchema(APP)
      .join('sal_customers as c', 'c.id', 'i.customer_id')
      .where('i.status', 'posted')
      .andWhere('i.invoice_date', '>=', query.date_from)
      .andWhere('i.invoice_date', '<=', query.date_to);

    applyBranchScope(q, 'i.branch_id', scope);

    if (query.branch_id) q.where('i.branch_id', query.branch_id);
    if (query.sales_rep_id) q.where('c.sales_rep_user_id', query.sales_rep_id);

    const rows = await q
      .groupBy('c.sales_rep_user_id')
      .orderByRaw('SUM(i.total_amount) DESC')
      .select<{ sales_rep_user_id: string | null; net_sales: string }[]>(
        'c.sales_rep_user_id',
        this.db().raw('CAST(SUM(i.total_amount) AS text) AS net_sales'),
      );

    return rows.map((r) => ({ ...r, net_sales: s4(r.net_sales) }));
  }
}
