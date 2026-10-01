import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import { isValidDate } from '../fiscal/fiscal-calendar';
import { FiscalService } from '../fiscal/fiscal.service';

import type { GeneralLedgerQueryDto } from './dto/general-ledger-query.dto';
import type { TrialBalanceQueryDto } from './dto/trial-balance-query.dto';

import { ReportsRepository } from './reports.repository';

import type {
  GeneralLedgerView,
  ReportAccountRow,
  TrialBalanceAmounts,
  TrialBalanceRow,
  TrialBalanceView,
} from './reports.types';

const DP = 4;

/*
 * Lower bound used when `from` is not sent (all history).
 */
const BEGINNING = '1900-01-01';

interface Net {
  opening: Decimal;
  periodDebit: Decimal;
  periodCredit: Decimal;
}

function zeroNet(): Net {
  return {
    opening: new Decimal(0),
    periodDebit: new Decimal(0),
    periodCredit: new Decimal(0),
  };
}

/*
 * Signed net (debit − credit) → two columns: debit side / credit side.
 */
function split(net: Decimal): { debit: string; credit: string } {
  return {
    debit: (net.gt(0) ? net : new Decimal(0)).toFixed(DP),
    credit: (net.lt(0) ? net.negated() : new Decimal(0)).toFixed(DP),
  };
}

function toAmounts(net: Net): TrialBalanceAmounts {
  const opening = split(net.opening);
  const closing = split(
    net.opening.plus(net.periodDebit).minus(net.periodCredit),
  );

  return {
    opening_debit: opening.debit,
    opening_credit: opening.credit,
    period_debit: net.periodDebit.toFixed(DP),
    period_credit: net.periodCredit.toFixed(DP),
    closing_debit: closing.debit,
    closing_credit: closing.credit,
  };
}

/*
 * FR-ACC-011 / 012 — read-only reports over posted entries
 * (parent only; optional branch filter).
 */
@Injectable()
export class ReportsService {
  constructor(
    private readonly reportsRepository: ReportsRepository,
    private readonly fiscalService: FiscalService,
  ) {}

  /*
   * GET /accounting/general-ledger/:accountId
   * A header account shows the lines of its whole sub-tree.
   */
  async getGeneralLedger(
    accountId: string,
    query: GeneralLedgerQueryDto,
  ): Promise<GeneralLedgerView> {
    this.assertRange(query.from, query.to);

    const account = await this.reportsRepository.findAccount(accountId);

    if (!account) {
      throw new NotFoundException({
        code: 'ACCOUNT_NOT_FOUND',
        message: 'Account was not found.',
      });
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const filters = {
      accountId,
      from: query.from,
      to: query.to,
      branchId: query.branch_id,
    };

    const [openingSum, periodSum, rows] = await Promise.all([
      query.from
        ? this.reportsRepository.sumLedger(filters, { before: query.from })
        : Promise.resolve({ debit: '0', credit: '0', line_count: '0' }),
      this.reportsRepository.sumLedger(filters, {
        from: query.from,
        to: query.to,
      }),
      this.reportsRepository.findLedgerLines(
        filters,
        limit,
        (page - 1) * limit,
      ),
    ]);

    /*
     * Natural direction: +1 for debit-normal, −1 for credit-normal.
     */
    const sign = account.normal_balance === 'debit' ? 1 : -1;
    const natural = (net: Decimal): Decimal => net.times(sign);

    const openingNet = new Decimal(openingSum.debit).minus(openingSum.credit);
    const periodDebit = new Decimal(periodSum.debit);
    const periodCredit = new Decimal(periodSum.credit);

    return {
      account,
      includes_sub_accounts: !account.is_postable,
      from: query.from ?? null,
      to: query.to ?? null,
      branch_id: query.branch_id ?? null,
      opening_balance: natural(openingNet).toFixed(DP),
      period_debit: periodDebit.toFixed(DP),
      period_credit: periodCredit.toFixed(DP),
      closing_balance: natural(
        openingNet.plus(periodDebit).minus(periodCredit),
      ).toFixed(DP),
      items: rows.map(({ cumulative_net, ...row }) => ({
        ...row,
        running_balance: natural(openingNet.plus(cumulative_net)).toFixed(DP),
      })),
      total: Number(periodSum.line_count),
      page,
      limit,
    };
  }

  /*
   * GET /accounting/trial-balance
   * Leaf totals from the ledger, rolled up to every parent account.
   */
  async getTrialBalance(
    query: TrialBalanceQueryDto,
  ): Promise<TrialBalanceView> {
    this.assertRange(query.from, query.to);

    const to = query.to ?? (await this.fiscalService.today());
    const from = query.from ?? BEGINNING;

    const [accounts, aggregates] = await Promise.all([
      this.reportsRepository.findAllAccounts(),
      this.reportsRepository.aggregateTrialBalance({
        from,
        to,
        branchId: query.branch_id,
      }),
    ]);

    const nets = new Map<string, Net>();

    for (const row of aggregates) {
      const net: Net = {
        opening: new Decimal(row.opening_debit).minus(row.opening_credit),
        periodDebit: new Decimal(row.period_debit),
        periodCredit: new Decimal(row.period_credit),
      };

      nets.set(row.account_id, net);
    }

    this.rollUp(accounts, nets);

    const rows: TrialBalanceRow[] = accounts.map((account) => ({
      account_id: account.id,
      code: account.code,
      name: account.name,
      account_type: account.account_type,
      normal_balance: account.normal_balance,
      parent_account_id: account.parent_account_id,
      level: account.level,
      is_postable: account.is_postable,
      is_active: account.is_active,
      ...toAmounts(nets.get(account.id) ?? zeroNet()),
    }));

    const totals = this.sumColumns(
      aggregates.map((row) =>
        toAmounts({
          opening: new Decimal(row.opening_debit).minus(row.opening_credit),
          periodDebit: new Decimal(row.period_debit),
          periodCredit: new Decimal(row.period_credit),
        }),
      ),
    );

    const difference = new Decimal(totals.closing_debit).minus(
      totals.closing_credit,
    );

    return {
      from: query.from ?? null,
      to,
      branch_id: query.branch_id ?? null,
      accounts: query.hide_zero
        ? rows.filter((row) => !this.isZeroRow(row))
        : rows,
      totals,
      is_balanced: difference.isZero(),
      difference: difference.toFixed(DP),
    };
  }

  /*
   * Adds each account's net to all its ancestors (deepest first).
   */
  private rollUp(accounts: ReportAccountRow[], nets: Map<string, Net>): void {
    const byId = new Map(accounts.map((account) => [account.id, account]));
    const ordered = [...accounts].sort((a, b) => b.level - a.level);

    for (const account of ordered) {
      const net = nets.get(account.id);

      if (!net || !account.parent_account_id) {
        continue;
      }

      const parent = byId.get(account.parent_account_id);

      if (!parent) {
        continue;
      }

      const parentNet = nets.get(parent.id) ?? zeroNet();

      nets.set(parent.id, {
        opening: parentNet.opening.plus(net.opening),
        periodDebit: parentNet.periodDebit.plus(net.periodDebit),
        periodCredit: parentNet.periodCredit.plus(net.periodCredit),
      });
    }
  }

  private sumColumns(rows: TrialBalanceAmounts[]): TrialBalanceAmounts {
    const keys: (keyof TrialBalanceAmounts)[] = [
      'opening_debit',
      'opening_credit',
      'period_debit',
      'period_credit',
      'closing_debit',
      'closing_credit',
    ];

    const totals = Object.fromEntries(
      keys.map((key) => [
        key,
        rows
          .reduce((sum, row) => sum.plus(row[key]), new Decimal(0))
          .toFixed(DP),
      ]),
    );

    return totals as unknown as TrialBalanceAmounts;
  }

  private isZeroRow(row: TrialBalanceAmounts): boolean {
    return [
      row.opening_debit,
      row.opening_credit,
      row.period_debit,
      row.period_credit,
      row.closing_debit,
      row.closing_credit,
    ].every((value) => new Decimal(value).isZero());
  }

  private assertRange(from?: string, to?: string): void {
    for (const date of [from, to]) {
      if (date !== undefined && !isValidDate(date)) {
        throw new UnprocessableEntityException({
          code: 'INVALID_DATE',
          message: 'Dates must be real dates in YYYY-MM-DD format.',
        });
      }
    }

    if (from && to && from > to) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE_RANGE',
        message: '`from` must be on or before `to`.',
      });
    }
  }
}
