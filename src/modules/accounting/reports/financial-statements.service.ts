import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';
import { isValidDate } from '../fiscal/fiscal-calendar';
import { FiscalService } from '../fiscal/fiscal.service';

import type {
  BalanceSheetQueryDto,
  IncomeStatementQueryDto,
  PeriodReportQueryDto,
} from './dto/financial-statements-query.dto';

import type {
  BalanceSheetView,
  CashFlowSection,
  CashFlowView,
  EquityChangeRow,
  EquityChangesView,
  IncomeStatementView,
  StatementAccountLine,
  StatementGroup,
  StatementSection,
  TaxReturnAccount,
  TaxReturnView,
} from './financial-statements.types';

import { ReportsRepository } from './reports.repository';
import type { ReportAccountRow } from './reports.types';

const DP = 4;
const BEGINNING = '1900-01-01';

/*
 * The statements are read with the same permission as the trial
 * balance: whoever can see the trial balance can see what is drawn
 * from it.
 */
const PERMISSION = 'acc.trial-balance.view';

interface Net {
  /* debit − credit before `from` */
  opening: Decimal;
  /* debit / credit between `from` and `to` */
  debit: Decimal;
  credit: Decimal;
}

interface Ledger {
  accounts: ReportAccountRow[];
  byId: Map<string, ReportAccountRow>;
  nets: Map<string, Net>;
}

type PlKey =
  | 'sales'
  | 'sales_deductions'
  | 'cost_of_sales'
  | 'operating_expenses'
  | 'financial_expenses'
  | 'other_income'
  | 'other_expenses';

type BsKey =
  | 'current_assets'
  | 'non_current_assets'
  | 'other_assets'
  | 'current_liabilities'
  | 'non_current_liabilities'
  | 'other_liabilities'
  | 'equity';

const ZERO_NET: Net = {
  opening: new Decimal(0),
  debit: new Decimal(0),
  credit: new Decimal(0),
};

function fmt(value: Decimal): string {
  return value.toFixed(DP);
}

function sum(values: Decimal[]): Decimal {
  return values.reduce((total, value) => total.plus(value), new Decimal(0));
}

/*
 * Checklist item #6 — income statement, balance sheet, changes in
 * equity, cash flow and the VAT return, per book (ACC-ENT). Read-only
 * over posted entries; nothing is stored.
 */
@Injectable()
export class FinancialStatementsService {
  constructor(
    private readonly reportsRepository: ReportsRepository,
    private readonly fiscalService: FiscalService,
    private readonly booksService: BooksService,
    private readonly access: BookAccessService,
  ) {}

  /* ------------------------------ income statement ---------------- */

  async getIncomeStatement(
    query: IncomeStatementQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<IncomeStatementView> {
    this.assertRange(query.from, query.to);

    const bookId = await this.bookFor(query.book_branch_id, user);
    const { to } = await this.fiscalService.reportEnd(query.to, query.from);
    const hideZero = query.hide_zero ?? true;
    const ledger = await this.load(
      bookId,
      query.from ?? BEGINNING,
      to,
      query.branch_id,
    );

    return {
      book_branch_id: bookId,
      branch_id: query.branch_id ?? null,
      from: query.from ?? null,
      to,
      ...this.incomeStatement(ledger, hideZero),
    };
  }

  private incomeStatement(
    ledger: Ledger,
    hideZero: boolean,
  ): Pick<IncomeStatementView, 'sections' | 'summary'> {
    const defs: { key: PlKey; label: string; credit: boolean }[] = [
      { key: 'sales', label: 'Sales', credit: true },
      {
        key: 'sales_deductions',
        label: 'Discounts and returns',
        credit: false,
      },
      { key: 'cost_of_sales', label: 'Cost of sales', credit: false },
      {
        key: 'operating_expenses',
        label: 'Operating expenses',
        credit: false,
      },
      {
        key: 'financial_expenses',
        label: 'Financial expenses',
        credit: false,
      },
      { key: 'other_income', label: 'Other income', credit: true },
      { key: 'other_expenses', label: 'Other expenses', credit: false },
    ];

    const sections = new Map<PlKey, StatementSection>();

    for (const def of defs) {
      const accounts = ledger.accounts.filter(
        (account) => this.isPl(account) && this.plKey(account) === def.key,
      );

      sections.set(
        def.key,
        this.section(ledger, def.key, def.label, accounts, hideZero, (net) =>
          def.credit
            ? net.credit.minus(net.debit)
            : net.debit.minus(net.credit),
        ),
      );
    }

    const total = (key: PlKey): Decimal =>
      new Decimal(sections.get(key)?.total ?? 0);

    const netSales = total('sales').minus(total('sales_deductions'));
    const grossProfit = netSales.minus(total('cost_of_sales'));
    const operatingProfit = grossProfit.minus(total('operating_expenses'));
    const netIncome = operatingProfit
      .minus(total('financial_expenses'))
      .plus(total('other_income'))
      .minus(total('other_expenses'));

    return {
      sections: [...sections.values()],
      summary: {
        net_sales: fmt(netSales),
        cost_of_sales: fmt(total('cost_of_sales')),
        gross_profit: fmt(grossProfit),
        gross_margin_pct: netSales.isZero()
          ? null
          : grossProfit.div(netSales).times(100).toFixed(2),
        operating_expenses: fmt(total('operating_expenses')),
        operating_profit: fmt(operatingProfit),
        financial_expenses: fmt(total('financial_expenses')),
        other_income: fmt(total('other_income')),
        other_expenses: fmt(total('other_expenses')),
        net_income: fmt(netIncome),
      },
    };
  }

  /* ------------------------------ balance sheet ------------------- */

  async getBalanceSheet(
    query: BalanceSheetQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<BalanceSheetView> {
    this.assertRange(undefined, query.as_of);

    const bookId = await this.bookFor(query.book_branch_id, user);
    const { to: asOf } = await this.fiscalService.reportEnd(query.as_of);
    const hideZero = query.hide_zero ?? true;
    const ledger = await this.load(
      bookId,
      BEGINNING,
      asOf,
      query.branch_id,
      false,
    );

    const defs: { key: BsKey; label: string; credit: boolean }[] = [
      { key: 'current_assets', label: 'Current assets', credit: false },
      {
        key: 'non_current_assets',
        label: 'Non-current assets',
        credit: false,
      },
      { key: 'other_assets', label: 'Other assets', credit: false },
      {
        key: 'current_liabilities',
        label: 'Current liabilities',
        credit: true,
      },
      {
        key: 'non_current_liabilities',
        label: 'Non-current liabilities',
        credit: true,
      },
      { key: 'other_liabilities', label: 'Other liabilities', credit: true },
      { key: 'equity', label: 'Equity', credit: true },
    ];

    const sections: StatementSection[] = defs.map((def) =>
      this.section(
        ledger,
        def.key,
        def.label,
        ledger.accounts.filter(
          (account) => !this.isPl(account) && this.bsKey(account) === def.key,
        ),
        hideZero,
        (net) =>
          def.credit
            ? net.credit.minus(net.debit)
            : net.debit.minus(net.credit),
      ),
    );

    const totalOf = (keys: BsKey[]): Decimal =>
      sum(
        sections
          .filter((section) => keys.includes(section.key as BsKey))
          .map((section) => new Decimal(section.total)),
      );

    const currentResult = sum(
      ledger.accounts
        .filter((account) => this.isPl(account) && account.is_postable)
        .map((account) => {
          const net = ledger.nets.get(account.id) ?? ZERO_NET;

          return net.credit.minus(net.debit);
        }),
    );

    const totalAssets = totalOf([
      'current_assets',
      'non_current_assets',
      'other_assets',
    ]);
    const totalLiabilities = totalOf([
      'current_liabilities',
      'non_current_liabilities',
      'other_liabilities',
    ]);
    const totalEquity = totalOf(['equity']).plus(currentResult);
    const difference = totalAssets.minus(totalLiabilities.plus(totalEquity));

    return {
      book_branch_id: bookId,
      branch_id: query.branch_id ?? null,
      as_of: asOf,
      sections,
      current_result: fmt(currentResult),
      total_assets: fmt(totalAssets),
      total_liabilities: fmt(totalLiabilities),
      total_equity: fmt(totalEquity),
      total_liabilities_and_equity: fmt(totalLiabilities.plus(totalEquity)),
      is_balanced: difference.isZero(),
      difference: fmt(difference),
    };
  }

  /* ------------------------------ changes in equity --------------- */

  async getEquityChanges(
    query: PeriodReportQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<EquityChangesView> {
    this.assertRange(query.from, query.to);

    const { to } = await this.fiscalService.reportEnd(query.to, query.from);

    const bookId = await this.bookFor(query.book_branch_id, user);
    const hideZero = query.hide_zero ?? true;
    const ledger = await this.load(bookId, query.from, to, query.branch_id);

    const groups = new Map<
      string,
      {
        code: string;
        name: string;
        opening: Decimal;
        add: Decimal;
        ded: Decimal;
      }
    >();

    for (const account of ledger.accounts) {
      if (
        this.isPl(account) ||
        !account.is_postable ||
        account.account_type !== 'equity'
      ) {
        continue;
      }

      const group = this.groupOf(account, ledger.byId);
      const net = ledger.nets.get(account.id) ?? ZERO_NET;
      const row = groups.get(group.id) ?? {
        code: group.code,
        name: group.name,
        opening: new Decimal(0),
        add: new Decimal(0),
        ded: new Decimal(0),
      };

      row.opening = row.opening.minus(net.opening);
      row.add = row.add.plus(net.credit);
      row.ded = row.ded.plus(net.debit);
      groups.set(group.id, row);
    }

    const rows: EquityChangeRow[] = [...groups.values()]
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((group) => ({
        key: `group_${group.code}`,
        label: group.name,
        code: group.code,
        opening: fmt(group.opening),
        additions: fmt(group.add),
        deductions: fmt(group.ded),
        closing: fmt(group.opening.plus(group.add).minus(group.ded)),
      }));

    /* the result of the periods that are not closed to equity */
    let plOpening = new Decimal(0);
    let plPeriod = new Decimal(0);

    for (const account of ledger.accounts) {
      if (!this.isPl(account) || !account.is_postable) continue;

      const net = ledger.nets.get(account.id) ?? ZERO_NET;

      plOpening = plOpening.minus(net.opening);
      plPeriod = plPeriod.plus(net.credit).minus(net.debit);
    }

    rows.push({
      key: 'current_result',
      label: 'Profit / loss',
      code: null,
      opening: fmt(plOpening),
      additions: fmt(plPeriod.gt(0) ? plPeriod : new Decimal(0)),
      deductions: fmt(plPeriod.lt(0) ? plPeriod.negated() : new Decimal(0)),
      closing: fmt(plOpening.plus(plPeriod)),
    });

    const shown = hideZero
      ? rows.filter((row) =>
          [row.opening, row.additions, row.deductions, row.closing].some(
            (value) => !new Decimal(value).isZero(),
          ),
        )
      : rows;
    const column = (pick: (row: EquityChangeRow) => string): string =>
      fmt(sum(shown.map((row) => new Decimal(pick(row)))));

    return {
      book_branch_id: bookId,
      branch_id: query.branch_id ?? null,
      from: query.from,
      to,
      rows: shown,
      total_opening: column((row) => row.opening),
      total_additions: column((row) => row.additions),
      total_deductions: column((row) => row.deductions),
      total_closing: column((row) => row.closing),
    };
  }

  /* ------------------------------ cash flow ----------------------- */

  /*
   * Indirect method. Every balance-sheet account other than cash moves
   * the cash by (credit − debit) of the period, so the sections only
   * decide where each movement is shown; the net change always agrees
   * with the movement of the cash accounts themselves.
   */
  async getCashFlow(
    query: PeriodReportQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<CashFlowView> {
    this.assertRange(query.from, query.to);

    const { to } = await this.fiscalService.reportEnd(query.to, query.from);

    const bookId = await this.bookFor(query.book_branch_id, user);
    const hideZero = query.hide_zero ?? true;
    const ledger = await this.load(bookId, query.from, to, query.branch_id);

    const cashAccounts = ledger.accounts.filter(
      (account) => !this.isPl(account) && this.isCash(account),
    );
    const cashIds = new Set(cashAccounts.map((account) => account.id));

    const netIncome = sum(
      ledger.accounts
        .filter((account) => this.isPl(account) && account.is_postable)
        .map((account) => {
          const net = ledger.nets.get(account.id) ?? ZERO_NET;

          return net.credit.minus(net.debit);
        }),
    );

    const buckets: Record<'operating' | 'investing' | 'financing', string> = {
      operating: 'Operating activities',
      investing: 'Investing activities',
      financing: 'Financing activities',
    };

    const sections: CashFlowSection[] = (
      Object.keys(buckets) as (keyof typeof buckets)[]
    ).map((key) => {
      const base = this.section(
        ledger,
        key,
        buckets[key],
        ledger.accounts.filter(
          (account) =>
            !this.isPl(account) &&
            !cashIds.has(account.id) &&
            this.cashFlowBucket(account) === key,
        ),
        hideZero,
        (net) => net.credit.minus(net.debit),
      );
      const total =
        key === 'operating'
          ? new Decimal(base.total).plus(netIncome)
          : new Decimal(base.total);

      return {
        key,
        label: base.label,
        total: fmt(total),
        groups: base.groups,
      };
    });

    const openingCash = sum(
      cashAccounts.map(
        (account) => (ledger.nets.get(account.id) ?? ZERO_NET).opening,
      ),
    );
    const cashMovement = sum(
      cashAccounts.map((account) => {
        const net = ledger.nets.get(account.id) ?? ZERO_NET;

        return net.debit.minus(net.credit);
      }),
    );
    const netChange = sum(
      sections.map((section) => new Decimal(section.total)),
    );

    /*
     * Accounts that moved in the period but have no cash-flow class of
     * their own: shown by the code rule. A custom chart should classify
     * them (PATCH /accounting/accounts/:id { cash_flow_class }).
     */
    const unclassified = ledger.accounts
      .filter((account) => {
        if (this.isPl(account) || !account.is_postable) return false;
        if (account.cash_flow_class) return false;

        const net = ledger.nets.get(account.id) ?? ZERO_NET;

        return !net.debit.isZero() || !net.credit.isZero();
      })
      .map((account) => ({
        account_id: account.id,
        code: account.code,
        name: account.name,
      }));

    return {
      book_branch_id: bookId,
      branch_id: query.branch_id ?? null,
      from: query.from,
      to,
      net_income: fmt(netIncome),
      unclassified_accounts: unclassified,
      sections,
      opening_cash: fmt(openingCash),
      net_change: fmt(netChange),
      closing_cash: fmt(openingCash.plus(cashMovement)),
      difference: fmt(cashMovement.minus(netChange)),
      cash_accounts: cashAccounts
        .filter((account) => account.is_postable)
        .map((account) => ({
          account_id: account.id,
          code: account.code,
          name: account.name,
        })),
    };
  }

  /* ------------------------------ tax return ---------------------- */

  /*
   * VAT return from the ledger: the movement of the accounts mapped to
   * `vat_payable` and `input_vat`. The split by tax group / rate comes
   * with the sales and purchase invoices that will carry the group on
   * their lines.
   */
  async getTaxReturn(
    query: PeriodReportQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<TaxReturnView> {
    this.assertRange(query.from, query.to);

    const { to } = await this.fiscalService.reportEnd(query.to, query.from);

    const bookId = await this.bookFor(query.book_branch_id, user);
    const ledger = await this.load(bookId, query.from, to, query.branch_id);

    const under = (key: string): ReportAccountRow[] => {
      const roots = new Set(
        ledger.accounts
          .filter((account) => account.system_key === key)
          .map((account) => account.id),
      );

      return ledger.accounts.filter(
        (account) =>
          account.is_postable &&
          this.hasAncestorIn(account, roots, ledger.byId),
      );
    };

    const outputAccounts = under('vat_payable');
    const inputAccounts = under('input_vat');
    const movement = (
      accounts: ReportAccountRow[],
    ): { debit: Decimal; credit: Decimal; opening: Decimal } => ({
      debit: sum(
        accounts.map((a) => (ledger.nets.get(a.id) ?? ZERO_NET).debit),
      ),
      credit: sum(
        accounts.map((a) => (ledger.nets.get(a.id) ?? ZERO_NET).credit),
      ),
      /* debit − credit before `from` */
      opening: sum(
        accounts.map((a) => (ledger.nets.get(a.id) ?? ZERO_NET).opening),
      ),
    });
    const output = movement(outputAccounts);
    const input = movement(inputAccounts);

    /*
     * Payments to / refunds from the authority (cash vouchers) settle
     * the liability: they leave the output / input movement and are
     * shown on their own.
     */
    const settlementRows = await this.reportsRepository.aggregateVatSettlements(
      {
        from: query.from,
        to,
        bookBranchId: bookId,
        accountIds: [...outputAccounts, ...inputAccounts].map((a) => a.id),
        branchId: query.branch_id,
      },
    );
    const outputIds = new Set(outputAccounts.map((a) => a.id));
    const settled = (ids: Set<string>, side: 'debit' | 'credit'): Decimal =>
      sum(
        settlementRows
          .filter((row) => ids.has(row.account_id))
          .map((row) => new Decimal(row[side])),
      );
    const inputIds = new Set(inputAccounts.map((a) => a.id));
    /* paid: debit on output VAT; refund received: credit on input VAT */
    const outputSettledDebit = settled(outputIds, 'debit');
    const outputSettledCredit = settled(outputIds, 'credit');
    const inputSettledCredit = settled(inputIds, 'credit');
    const inputSettledDebit = settled(inputIds, 'debit');

    output.debit = output.debit.minus(outputSettledDebit);
    output.credit = output.credit.minus(outputSettledCredit);
    input.credit = input.credit.minus(inputSettledCredit);
    input.debit = input.debit.minus(inputSettledDebit);

    const paid = outputSettledDebit.minus(outputSettledCredit);
    const refunded = inputSettledCredit.minus(inputSettledDebit);
    const netPaid = paid.minus(refunded);

    const outputNet = output.credit.minus(output.debit);
    const inputNet = input.debit.minus(input.credit);
    const netForPeriod = outputNet.minus(inputNet);
    /* output is credit-natural, input is debit-natural */
    const opening = output.opening.negated().minus(input.opening);

    const salesAccounts = ledger.accounts.filter(
      (account) =>
        this.isPl(account) &&
        account.is_postable &&
        (this.plKey(account) === 'sales' ||
          this.plKey(account) === 'sales_deductions'),
    );
    const netSales = sum(
      salesAccounts.map((account) => {
        const net = ledger.nets.get(account.id) ?? ZERO_NET;

        /* credit − debit: discounts and returns (debit) reduce the sales */
        return net.credit.minus(net.debit);
      }),
    );
    const toRef = (account: ReportAccountRow): TaxReturnAccount => ({
      account_id: account.id,
      code: account.code,
      name: account.name,
    });

    return {
      book_branch_id: bookId,
      branch_id: query.branch_id ?? null,
      from: query.from,
      to,
      net_sales: fmt(netSales),
      output_vat: {
        collected: fmt(output.credit),
        reductions: fmt(output.debit),
        net: fmt(outputNet),
        accounts: outputAccounts.map(toRef),
      },
      input_vat: {
        claimed: fmt(input.debit),
        reductions: fmt(input.credit),
        net: fmt(inputNet),
        accounts: inputAccounts.map(toRef),
      },
      net_vat_for_period: fmt(netForPeriod),
      opening_balance: fmt(opening),
      settlements: {
        paid: fmt(paid),
        refunded: fmt(refunded),
        net_paid: fmt(netPaid),
      },
      closing_balance: fmt(opening.plus(netForPeriod).minus(netPaid)),
      vat_accounts_mapped:
        outputAccounts.length > 0 && inputAccounts.length > 0,
    };
  }

  /* ------------------------------ helpers ------------------------- */

  private async bookFor(
    requested: string | undefined,
    user: AuthenticatedUserContext,
  ): Promise<string> {
    const bookId = requested ?? (await this.booksService.motherBranchId());

    await this.access.assertRead(user, PERMISSION, bookId);

    return bookId;
  }

  private async load(
    bookId: string,
    from: string,
    to: string,
    branchId?: string,
    /* the balance sheet keeps the closing entry (results → equity) */
    excludeClosing = true,
  ): Promise<Ledger> {
    const [accounts, aggregates] = await Promise.all([
      this.reportsRepository.findAllAccounts([bookId]),
      this.reportsRepository.aggregateTrialBalance({
        from,
        to,
        bookBranchId: bookId,
        branchId,
        excludeClosing,
      }),
    ]);
    const nets = new Map<string, Net>();

    for (const row of aggregates) {
      nets.set(row.account_id, {
        opening: new Decimal(row.opening_debit).minus(row.opening_credit),
        debit: new Decimal(row.period_debit),
        credit: new Decimal(row.period_credit),
      });
    }

    return {
      accounts,
      byId: new Map(accounts.map((account) => [account.id, account])),
      nets,
    };
  }

  /*
   * One statement section: the postable accounts given, grouped under
   * their level-3 group, with the amount each one contributes.
   */
  private section(
    ledger: Ledger,
    key: string,
    label: string,
    accounts: ReportAccountRow[],
    hideZero: boolean,
    amountOf: (net: Net) => Decimal,
  ): StatementSection {
    const groups = new Map<string, StatementGroup>();

    for (const account of accounts) {
      if (!account.is_postable) continue;

      const amount = amountOf(ledger.nets.get(account.id) ?? ZERO_NET);

      if (hideZero && amount.isZero()) continue;

      const group = this.groupOf(account, ledger.byId);
      const entry = groups.get(group.id) ?? {
        code: group.code,
        name: group.name,
        amount: fmt(new Decimal(0)),
        accounts: [] as StatementAccountLine[],
      };

      entry.accounts.push({
        account_id: account.id,
        code: account.code,
        name: account.name,
        amount: fmt(amount),
      });
      entry.amount = fmt(new Decimal(entry.amount).plus(amount));
      groups.set(group.id, entry);
    }

    const ordered = [...groups.values()].sort((a, b) =>
      a.code.localeCompare(b.code),
    );

    for (const group of ordered) {
      group.accounts.sort((a, b) => a.code.localeCompare(b.code));
    }

    return {
      key,
      label,
      total: fmt(sum(ordered.map((group) => new Decimal(group.amount)))),
      groups: ordered,
    };
  }

  /*
   * The level-3 ancestor of an account (the account itself when the
   * chart has no level 3 above it).
   */
  private groupOf(
    account: ReportAccountRow,
    byId: Map<string, ReportAccountRow>,
  ): { id: string; code: string; name: string } {
    let current: ReportAccountRow | undefined = account;

    while (current && current.level > 3 && current.parent_account_id) {
      current = byId.get(current.parent_account_id);
    }

    const group = current ?? account;

    return { id: group.id, code: group.code, name: group.name };
  }

  private hasAncestorIn(
    account: ReportAccountRow,
    roots: Set<string>,
    byId: Map<string, ReportAccountRow>,
  ): boolean {
    let current: ReportAccountRow | undefined = account;

    while (current) {
      if (roots.has(current.id)) return true;

      current = current.parent_account_id
        ? byId.get(current.parent_account_id)
        : undefined;
    }

    return false;
  }

  /*
   * Income-statement accounts: revenue / expense types, and «other»
   * accounts the accountant marked as income statement.
   */
  private isPl(account: ReportAccountRow): boolean {
    if (account.statement) return account.statement === 'income_statement';

    return (
      account.account_type === 'revenue' || account.account_type === 'expense'
    );
  }

  private plKey(account: ReportAccountRow): PlKey {
    const key = account.system_key ?? '';
    const code = account.code;

    if (account.account_type === 'revenue') {
      if (/^(discount_|returns_)/.test(key) || code.startsWith('42')) {
        return 'sales_deductions';
      }

      if (
        key.startsWith('sales_') ||
        key === 'service_charge' ||
        key === 'delivery_fee_income' ||
        code.startsWith('41')
      ) {
        return 'sales';
      }

      return 'other_income';
    }

    if (account.account_type === 'expense') {
      if (
        key.startsWith('cogs_') ||
        ['waste_expense', 'inventory_adjustment', 'staff_meals'].includes(
          key,
        ) ||
        code.startsWith('5')
      ) {
        return 'cost_of_sales';
      }

      if (code.startsWith('65')) return 'financial_expenses';

      return 'operating_expenses';
    }

    return account.normal_balance === 'credit'
      ? 'other_income'
      : 'other_expenses';
  }

  private bsKey(account: ReportAccountRow): BsKey {
    const code = account.code;

    switch (account.account_type) {
      case 'asset':
        if (code.startsWith('11')) return 'current_assets';

        return code.startsWith('12') ? 'non_current_assets' : 'other_assets';
      case 'liability':
        if (code.startsWith('21')) return 'current_liabilities';

        return code.startsWith('22')
          ? 'non_current_liabilities'
          : 'other_liabilities';
      case 'equity':
        return 'equity';
      default:
        return account.normal_balance === 'debit'
          ? 'other_assets'
          : 'other_liabilities';
    }
  }

  /*
   * Cash and bank accounts (groups 1101 / 1102 or the cash mapping).
   */
  private isCash(account: ReportAccountRow): boolean {
    /* the account's own classification wins over the code rule */
    if (account.cash_flow_class) return account.cash_flow_class === 'cash';

    if (account.account_type !== 'asset') return false;

    return (
      account.code.startsWith('1101') ||
      account.code.startsWith('1102') ||
      account.system_key === 'cash_drawer' ||
      account.system_key === 'cash_main'
    );
  }

  private cashFlowBucket(
    account: ReportAccountRow,
  ): 'operating' | 'investing' | 'financing' {
    /* the account's own classification wins over the code rule */
    if (account.cash_flow_class && account.cash_flow_class !== 'cash') {
      return account.cash_flow_class;
    }

    const code = account.code;

    /* the accumulated depreciation is the non-cash add-back */
    if (code.startsWith('1202')) return 'operating';
    if (code.startsWith('12') || code.startsWith('19')) return 'investing';
    /* head office / branch current accounts are inter-entity funding */
    if (code.startsWith('1108') || code.startsWith('2105')) return 'financing';
    /* provisions (end of service) belong to operations */
    if (code.startsWith('2202')) return 'operating';
    if (code.startsWith('22')) return 'financing';
    if (account.account_type === 'equity') return 'financing';

    return 'operating';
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
