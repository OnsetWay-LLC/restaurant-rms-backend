import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { toCsv } from '../reports/ledger-csv';
import { AccScopeService } from '../n7/n7-scope.service';
import { MAX_DECIMALS, pageOf } from '../n7/n7.common';
import type { PageResult } from '../n7/n7.common';

import { CostCentersRepository } from './cost-centers.repository';
import type {
  CostCenter,
  CostCenterLineRow,
  CostCenterReport,
  CostCenterReportRow,
  ReportAccountAmount,
} from './cost-centers.types';
import type {
  CostCenterLinesQueryDto,
  CostCenterReportQueryDto,
} from './dto/cost-centers.dto';

const REPORT = 'acc.cost_center.report';

interface Acc {
  revenue: Decimal;
  expense: Decimal;
  lines: number;
  accounts: Map<string, ReportAccountAmount>;
}

function emptyAcc(): Acc {
  return {
    revenue: new Decimal(0),
    expense: new Decimal(0),
    lines: 0,
    accounts: new Map<string, ReportAccountAmount>(),
  };
}

const fixed = (value: Decimal): string => value.toFixed(MAX_DECIMALS);

/*
 * Cost centre profit / expense report. Revenue = credit - debit of revenue
 * accounts, expense = debit - credit of expense accounts, on posted (and
 * reversed, so the reversal nets out) entries, year-close entries left out.
 * Lines without a tag go to the "untagged" bucket, so the grand total is
 * always the P&L of the period.
 */
@Injectable()
export class CostCenterReportService {
  constructor(
    private readonly repository: CostCentersRepository,
    private readonly scope: AccScopeService,
  ) {}

  async report(
    query: CostCenterReportQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<CostCenterReport> {
    if (query.from > query.to) {
      throw new UnprocessableEntityException({
        code: 'INVALID_RANGE',
        message: 'from must be before to.',
      });
    }

    const books = await this.scope.readableBookIds(user, REPORT);

    if (query.branch_id) {
      await this.scope.assertRead(user, REPORT, query.branch_id);
    }

    const includeChildren = query.include_children !== 'false';
    const withAccounts = query.group_by === 'cost_center_account';
    const [rows, centres] = await Promise.all([
      this.repository.reportRows(
        books,
        query.from,
        query.to,
        query.branch_id ?? null,
      ),
      this.repository.list(),
    ]);
    const direct = new Map<string, Acc>();
    const untagged = emptyAcc();

    for (const row of rows) {
      const target = row.cost_center_id
        ? (direct.get(row.cost_center_id) ?? emptyAcc())
        : untagged;

      if (row.cost_center_id) direct.set(row.cost_center_id, target);

      const revenue = new Decimal(row.revenue);
      const expense = new Decimal(row.expense);

      target.revenue = target.revenue.plus(revenue);
      target.expense = target.expense.plus(expense);
      target.lines += Number(row.lines_count);
      target.accounts.set(row.account_id, {
        account_id: row.account_id,
        account_code: row.account_code,
        account_name: row.account_name,
        account_type: row.account_type,
        amount: fixed(row.account_type === 'revenue' ? revenue : expense),
      });
    }

    const scopeIds = query.cost_center_id
      ? this.subtree(query.cost_center_id, centres)
      : null;
    const includeInactive = query.include_inactive === 'true';
    const items: CostCenterReportRow[] = [];

    for (const centre of centres) {
      if (scopeIds && !scopeIds.has(centre.id)) continue;

      const own = direct.get(centre.id) ?? emptyAcc();
      const total = includeChildren
        ? this.rollup(centre.id, centres, direct)
        : own;
      const hasActivity = total.lines > 0;

      if (!hasActivity && centre.status === 'inactive' && !includeInactive)
        continue;

      items.push(this.toRow(centre, own, total, withAccounts));
    }

    const totals = emptyAcc();

    for (const acc of [...direct.values(), untagged]) {
      totals.revenue = totals.revenue.plus(acc.revenue);
      totals.expense = totals.expense.plus(acc.expense);
    }

    return {
      from: query.from,
      to: query.to,
      include_children: includeChildren,
      items,
      totals: {
        revenue: fixed(totals.revenue),
        expense: fixed(totals.expense),
        net: fixed(totals.revenue.minus(totals.expense)),
      },
      untagged: {
        revenue: fixed(untagged.revenue),
        expense: fixed(untagged.expense),
        net: fixed(untagged.revenue.minus(untagged.expense)),
      },
    };
  }

  /* Excel-ready CSV of the same report */
  async csv(
    query: CostCenterReportQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<{ filename: string; csv: string }> {
    const data = await this.report(query, user);
    const headers = [
      'code',
      'name',
      'level',
      'revenue',
      'expense',
      'net',
      'account_code',
      'account_name',
      'account_amount',
    ];
    const lines: Array<Array<string | number | null>> = [];

    for (const item of data.items) {
      lines.push([
        item.code,
        item.name,
        item.level_no,
        Number(item.total_revenue),
        Number(item.total_expense),
        Number(item.total_net),
        null,
        null,
        null,
      ]);

      for (const account of item.accounts ?? []) {
        lines.push([
          item.code,
          item.name,
          item.level_no,
          null,
          null,
          null,
          account.account_code,
          account.account_name,
          Number(account.amount),
        ]);
      }
    }

    lines.push([
      null,
      'UNTAGGED',
      0,
      Number(data.untagged.revenue),
      Number(data.untagged.expense),
      Number(data.untagged.net),
      null,
      null,
      null,
    ]);
    lines.push([
      null,
      'TOTAL',
      0,
      Number(data.totals.revenue),
      Number(data.totals.expense),
      Number(data.totals.net),
      null,
      null,
      null,
    ]);

    return {
      filename: `cost-centers_${data.from}_${data.to}.csv`,
      csv: toCsv(headers, lines),
    };
  }

  async lines(
    costCenterId: string,
    query: CostCenterLinesQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<PageResult<CostCenterLineRow>> {
    const books = await this.scope.readableBookIds(user, REPORT);
    const centres = await this.repository.list();
    const ids = [...this.subtree(costCenterId, centres)];
    const paging = pageOf(query.page, query.limit);
    const result = await this.repository.lines(
      books,
      ids,
      query.from,
      query.to,
      paging.limit,
      paging.offset,
    );

    return { ...result, page: paging.page, limit: paging.limit };
  }

  /* ------------------------------- helpers -------------------------------- */

  private subtree(rootId: string, centres: CostCenter[]): Set<string> {
    const result = new Set<string>([rootId]);
    let grew = true;

    while (grew) {
      grew = false;

      for (const centre of centres) {
        if (
          centre.parent_id &&
          result.has(centre.parent_id) &&
          !result.has(centre.id)
        ) {
          result.add(centre.id);
          grew = true;
        }
      }
    }

    return result;
  }

  private rollup(
    rootId: string,
    centres: CostCenter[],
    direct: Map<string, Acc>,
  ): Acc {
    const total = emptyAcc();

    for (const id of this.subtree(rootId, centres)) {
      const acc = direct.get(id);

      if (!acc) continue;

      total.revenue = total.revenue.plus(acc.revenue);
      total.expense = total.expense.plus(acc.expense);
      total.lines += acc.lines;

      for (const [key, value] of acc.accounts) {
        const existing = total.accounts.get(key);

        total.accounts.set(key, {
          ...value,
          amount: fixed(new Decimal(existing?.amount ?? 0).plus(value.amount)),
        });
      }
    }

    return total;
  }

  private toRow(
    centre: CostCenter,
    own: Acc,
    total: Acc,
    withAccounts: boolean,
  ): CostCenterReportRow {
    return {
      cost_center_id: centre.id,
      parent_id: centre.parent_id,
      code: centre.code,
      name: centre.name_ar,
      level_no: centre.level_no,
      status: centre.status,
      direct_revenue: fixed(own.revenue),
      direct_expense: fixed(own.expense),
      direct_net: fixed(own.revenue.minus(own.expense)),
      total_revenue: fixed(total.revenue),
      total_expense: fixed(total.expense),
      total_net: fixed(total.revenue.minus(total.expense)),
      lines_count: total.lines,
      accounts: withAccounts
        ? [...total.accounts.values()].sort((a, b) =>
            a.account_code.localeCompare(b.account_code),
          )
        : undefined,
    };
  }
}
