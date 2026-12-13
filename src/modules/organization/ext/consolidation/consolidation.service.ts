import { createHash } from 'node:crypto';

import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../../database/database.service';
import { buildCsv } from '../../../system-tools/common/csv-writer';
import type { CsvValue } from '../../../system-tools/common/csv-writer';
import { OrgAuditService } from '../common/org-audit.service';
import { APP, assertIsoDay, dec4 } from '../common/org.util';
import type {
  ListConsolidationQueryDto,
  RunConsolidationDto,
} from '../dto/org-ext.dto';
import { HierarchyService } from '../restructure/hierarchy.service';
import type { StructureNode } from '../restructure/hierarchy.service';

export interface StatementLine {
  code: string;
  name: string;
  amount: string;
}

export interface StatementSection {
  key: string;
  label: string;
  lines: StatementLine[];
  total: string;
}

export interface BranchResult {
  branch_id: string;
  branch_name: string;
  revenue: string;
  expenses: string;
  net_income: string;
}

export interface IncomeStatementData {
  sections: StatementSection[];
  total_revenue: string;
  total_expenses: string;
  net_income: string;
  eliminated_revenue: string;
  eliminated_expenses: string;
  by_branch: BranchResult[];
}

export interface BalanceSheetData {
  assets: StatementSection;
  liabilities: StatementSection;
  equity: StatementSection;
  other: StatementSection;
  unclosed_result: string;
  currency_translation_difference: string;
  total_assets: string;
  total_liabilities_and_equity: string;
  difference: string;
}

export interface ConsolidationRun {
  id: string;
  period_start: string;
  period_end: string;
  scope_key: string;
  version: number;
  mode: 'draft' | 'posted';
  status: 'completed' | 'superseded';
  included_branch_ids: string[];
  root_branch_id: string | null;
  base_currency: string;
  structure: StructureNode[];
  notes: string | null;
  created_by: string | null;
  created_at: Date;
}

export interface ConsolidatedStatement {
  statement_type: 'income' | 'balance_sheet';
  data: IncomeStatementData | BalanceSheetData;
}

export interface ConsolidationDetail {
  run: ConsolidationRun;
  statements: ConsolidatedStatement[];
  eliminations_count: number;
}

export interface ConsolidationPage {
  data: ConsolidationRun[];
  total: number;
  limit: number;
  offset: number;
}

export interface EliminationEntry {
  id: string;
  consolidation_run_id: string;
  source_transaction_id: string;
  kind: 'pnl' | 'balance_memo';
  gl_account_id: string;
  gl_account_code: string;
  gl_account_name: string;
  branch_id: string;
  side: 'debit' | 'credit';
  amount: string;
}

interface LedgerRow {
  book_branch_id: string;
  ccode: string;
  name: string;
  account_type: string;
  statement: string;
  normal_balance: string;
  debit: string;
  credit: string;
}

interface TxRow {
  id: string;
  from_branch_id: string;
  to_branch_id: string;
  amount: string;
  from_account_id: string;
  to_account_id: string;
}

interface AccountInfo {
  id: string;
  ccode: string;
  statement: string;
}

interface Bucket {
  ccode: string;
  name: string;
  account_type: string;
  normal_balance: string;
  debit: Decimal;
  credit: Decimal;
}

interface EliminationDraft {
  source_transaction_id: string;
  kind: 'pnl' | 'balance_memo';
  gl_account_id: string;
  branch_id: string;
  side: 'debit' | 'credit';
  amount: string;
  ccode: string;
}

const RUN_COLUMNS = [
  'id',
  'period_start',
  'period_end',
  'scope_key',
  'version',
  'mode',
  'status',
  'included_branch_ids',
  'root_branch_id',
  'base_currency',
  'structure',
  'notes',
  'created_by',
  'created_at',
];

const POSTED = `e.status IN ('posted', 'reversed')`;

function zero(): Decimal {
  return new Decimal(0);
}

/*
 * FR-ORG-014 / FR-ORG-015 / BR-ORG-09 / BR-ORG-12 / BR-ORG-19 -
 * consolidated income statement and balance sheet over the books of the
 * branches, with the intercompany effect eliminated.
 *
 * Every journal line of this system is already stored in the restaurant
 * (base) currency, so no translation is needed and the translation
 * difference line is 0.0000. Elimination: a posted intercompany
 * transaction between two included branches whose two accounts are BOTH
 * income-statement accounts (shared service: revenue in the giver, expense
 * in the receiver) is taken out of the consolidated revenue and expenses
 * (kind pnl). A transfer of cash / inventory only moves an asset, its
 * Due-To / Due-From balances cancel because both branches are included;
 * it is recorded as a balance_memo row for the trace and not applied.
 * Failed / pending / reversed transactions are ignored. A run is never
 * overwritten: the next run of the same period and scope is version + 1.
 */
@Injectable()
export class ConsolidationService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: OrgAuditService,
    private readonly hierarchy: HierarchyService,
  ) {}

  async run(
    dto: RunConsolidationDto,
    actorUserId: string,
  ): Promise<ConsolidationDetail> {
    assertIsoDay(dto.period_start, 'period_start');
    assertIsoDay(dto.period_end, 'period_end');

    if (dto.period_end < dto.period_start) {
      throw new UnprocessableEntityException({
        code: 'INVALID_PERIOD',
        message: 'period_end cannot be before period_start.',
      });
    }

    const knex = this.databaseService.getConnection();
    const structure = await this.hierarchy.structureAsOf(dto.period_end, knex);
    const books = await knex('acc_books')
      .withSchema(APP)
      .select<{ branch_id: string }[]>('branch_id');
    const bookIds = new Set(books.map((row) => row.branch_id));
    const known = new Set(structure.map((node) => node.id));
    let requested: string[];

    if (dto.branch_ids && dto.branch_ids.length > 0) {
      const unknown = dto.branch_ids.filter((id) => !known.has(id));

      if (unknown.length > 0) {
        throw new UnprocessableEntityException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Some branches do not exist.',
          branch_ids: unknown,
        });
      }

      requested = dto.branch_ids;
    } else if (dto.root_branch_id) {
      if (!known.has(dto.root_branch_id)) {
        throw new UnprocessableEntityException({
          code: 'BRANCH_NOT_FOUND',
          message: 'The root branch does not exist.',
          branch_id: dto.root_branch_id,
        });
      }

      requested = this.hierarchy.descendantIds(structure, dto.root_branch_id);
    } else {
      requested = structure.map((node) => node.id);
    }

    /* O1: franchisees are not owned by the group (unless asked for) */
    const scope = dto.ownership_scope ?? 'owned';
    let excludedByOwnership = 0;

    if (!dto.branch_ids || dto.branch_ids.length === 0) {
      const types = await knex('branches')
        .withSchema(APP)
        .select<{ id: string; contract_type: string }[]>('id', 'contract_type')
        .whereIn('id', requested);
      const franchise = new Set(
        types
          .filter((row) => row.contract_type === 'franchise')
          .map((row) => row.id),
      );
      const before = requested.length;

      requested = requested.filter((id) =>
        scope === 'all'
          ? true
          : scope === 'franchise'
            ? franchise.has(id)
            : !franchise.has(id),
      );
      excludedByOwnership = before - requested.length;
    }

    const included = requested.filter((id) => bookIds.has(id)).sort();
    const skipped = requested.filter((id) => !bookIds.has(id));

    if (included.length === 0) {
      throw new UnprocessableEntityException({
        code: 'NO_BOOKS_TO_CONSOLIDATE',
        message: 'None of the chosen branches has an accounting book yet.',
      });
    }

    if (dto.mode === 'posted') {
      await this.assertPeriodsClosed(knex, dto.period_start, dto.period_end);
    }

    const scopeKey =
      !dto.branch_ids && !dto.root_branch_id && excludedByOwnership === 0
        ? 'all'
        : createHash('sha1').update(included.join(',')).digest('hex');
    const baseCurrency = await this.baseCurrency(knex);
    const income = await this.ledger(
      knex,
      included,
      dto.period_start,
      dto.period_end,
      'income',
    );
    const balance = await this.ledger(
      knex,
      included,
      null,
      dto.period_end,
      'balance',
    );
    const result = await this.ledger(
      knex,
      included,
      null,
      dto.period_end,
      'income',
    );
    const eliminations = await this.eliminationsFor(
      knex,
      included,
      dto.period_start,
      dto.period_end,
    );
    const names = new Map(structure.map((node) => [node.id, node.name]));
    const incomeData = this.incomeStatement(income, eliminations, names);
    const balanceData = this.balanceSheet(balance, result);
    const runId = await knex.transaction(async (trx) => {
      const previous = await trx('org_consolidation_runs')
        .withSchema(APP)
        .select<
          { id: string; version: number; mode: string; status: string }[]
        >('id', 'version', 'mode', 'status')
        .where({
          period_start: dto.period_start,
          period_end: dto.period_end,
          scope_key: scopeKey,
        })
        .forUpdate();
      const activePosted = previous.find(
        (row) => row.mode === 'posted' && row.status === 'completed',
      );

      if (
        dto.mode === 'posted' &&
        activePosted &&
        dto.confirm_new_version !== true
      ) {
        throw new ConflictException({
          code: 'CONSOLIDATION_ALREADY_POSTED',
          message:
            'This period was already consolidated as posted. Send confirm_new_version=true to create a new version.',
          existing_run_id: activePosted.id,
          existing_version: activePosted.version,
        });
      }

      const version =
        previous.reduce((max, row) => Math.max(max, row.version), 0) + 1;
      const supersede = previous
        .filter(
          (row) =>
            row.status === 'completed' &&
            (row.mode === 'draft' || dto.mode === 'posted'),
        )
        .map((row) => row.id);

      if (supersede.length > 0) {
        await trx('org_consolidation_runs')
          .withSchema(APP)
          .whereIn('id', supersede)
          .update({ status: 'superseded' });
      }

      const [created] = await trx('org_consolidation_runs')
        .withSchema(APP)
        .insert({
          period_start: dto.period_start,
          period_end: dto.period_end,
          scope_key: scopeKey,
          version,
          mode: dto.mode,
          status: 'completed',
          included_branch_ids: included,
          root_branch_id: dto.root_branch_id ?? null,
          base_currency: baseCurrency,
          structure: JSON.stringify(
            structure.filter((node) => included.includes(node.id)),
          ),
          notes: dto.notes?.trim() || null,
          created_by: actorUserId,
        })
        .returning<{ id: string }[]>('id');

      if (eliminations.length > 0) {
        await trx('org_elimination_entries')
          .withSchema(APP)
          .insert(
            eliminations.map((entry) => ({
              consolidation_run_id: created.id,
              source_transaction_id: entry.source_transaction_id,
              kind: entry.kind,
              gl_account_id: entry.gl_account_id,
              branch_id: entry.branch_id,
              side: entry.side,
              amount: entry.amount,
            })),
          );
      }

      await trx('org_consolidated_statements')
        .withSchema(APP)
        .insert([
          {
            consolidation_run_id: created.id,
            statement_type: 'income',
            data: JSON.stringify(incomeData),
          },
          {
            consolidation_run_id: created.id,
            statement_type: 'balance_sheet',
            data: JSON.stringify(balanceData),
          },
        ]);

      await this.audit.record(trx, {
        entity: 'consolidation_run',
        entityId: created.id,
        eventType: 'consolidation_run_completed',
        after: {
          period_start: dto.period_start,
          period_end: dto.period_end,
          mode: dto.mode,
          version,
          branches: included.length,
          skipped_branch_ids: skipped,
          ownership_scope: scope,
          excluded_by_ownership: excludedByOwnership,
        },
        actorUserId,
      });

      if (eliminations.length > 0) {
        await this.audit.record(trx, {
          entity: 'consolidation_run',
          entityId: created.id,
          eventType: 'elimination_entries_generated',
          after: { count: eliminations.length },
          actorUserId,
        });
      }

      return created.id;
    });

    return this.get(runId);
  }

  async list(query: ListConsolidationQueryDto): Promise<ConsolidationPage> {
    const knex = this.databaseService.getConnection();
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    const base = (): Knex.QueryBuilder => {
      const builder = knex('org_consolidation_runs').withSchema(APP);

      if (query.mode) builder.where({ mode: query.mode });

      if (query.status) builder.where({ status: query.status });

      return builder;
    };
    const totalRows = await base().count<{ count: string }[]>('id as count');
    const data = await base()
      .select<ConsolidationRun[]>(RUN_COLUMNS)
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset(offset);

    return { data, total: Number(totalRows[0]?.count ?? 0), limit, offset };
  }

  async get(id: string): Promise<ConsolidationDetail> {
    const knex = this.databaseService.getConnection();
    const run = await knex('org_consolidation_runs')
      .withSchema(APP)
      .select<ConsolidationRun[]>(RUN_COLUMNS)
      .where({ id })
      .first();

    if (!run) {
      throw new NotFoundException({
        code: 'CONSOLIDATION_RUN_NOT_FOUND',
        message: 'Consolidation run was not found.',
      });
    }

    const statements = await knex('org_consolidated_statements')
      .withSchema(APP)
      .select<ConsolidatedStatement[]>('statement_type', 'data')
      .where({ consolidation_run_id: id })
      .orderBy('statement_type', 'asc');
    const count = await knex('org_elimination_entries')
      .withSchema(APP)
      .where({ consolidation_run_id: id })
      .count<{ count: string }[]>('id as count');

    return {
      run,
      statements,
      eliminations_count: Number(count[0]?.count ?? 0),
    };
  }

  async statements(id: string): Promise<ConsolidatedStatement[]> {
    return (await this.get(id)).statements;
  }

  /* B41: without consolidation_run_id every run's entries come back (newest 1000) */
  async eliminations(runId?: string): Promise<EliminationEntry[]> {
    const knex = this.databaseService.getConnection();

    if (runId) await this.get(runId);

    const query = knex('org_elimination_entries as x')
      .withSchema(APP)
      .join('acc_accounts as a', 'a.id', 'x.gl_account_id')
      .select<EliminationEntry[]>(
        'x.id',
        'x.consolidation_run_id',
        'x.source_transaction_id',
        'x.kind',
        'x.gl_account_id',
        'a.code as gl_account_code',
        'a.name as gl_account_name',
        'x.branch_id',
        'x.side',
        'x.amount',
      )
      .orderBy('x.source_transaction_id', 'asc')
      .orderBy('x.side', 'asc');

    if (runId) void query.where('x.consolidation_run_id', runId);
    else void query.limit(1000);

    return query;
  }

  async exportCsv(
    id: string,
    actorUserId: string,
  ): Promise<{ filename: string; content: Buffer }> {
    const detail = await this.get(id);
    const rows: CsvValue[][] = [];
    const income = detail.statements.find((s) => s.statement_type === 'income');
    const balance = detail.statements.find(
      (s) => s.statement_type === 'balance_sheet',
    );

    if (income) {
      const data = income.data as IncomeStatementData;

      for (const section of data.sections) {
        for (const line of section.lines) {
          rows.push([
            'income',
            section.label,
            line.code,
            line.name,
            line.amount,
          ]);
        }

        rows.push(['income', section.label, '', 'TOTAL', section.total]);
      }

      rows.push(['income', '', '', 'NET INCOME', data.net_income]);
    }

    if (balance) {
      const data = balance.data as BalanceSheetData;

      for (const section of [
        data.assets,
        data.liabilities,
        data.equity,
        data.other,
      ]) {
        for (const line of section.lines) {
          rows.push([
            'balance_sheet',
            section.label,
            line.code,
            line.name,
            line.amount,
          ]);
        }

        rows.push(['balance_sheet', section.label, '', 'TOTAL', section.total]);
      }

      rows.push([
        'balance_sheet',
        'Equity',
        '',
        'Result not yet closed',
        data.unclosed_result,
      ]);
    }

    for (const entry of await this.eliminations(id)) {
      rows.push([
        'elimination',
        entry.kind,
        entry.gl_account_code,
        entry.gl_account_name,
        `${entry.side}:${entry.amount}`,
      ]);
    }

    await this.audit.record(this.databaseService.getConnection(), {
      entity: 'consolidation_run',
      entityId: id,
      eventType: 'consolidation_exported',
      after: { format: 'csv' },
      actorUserId,
    });

    return {
      filename: `consolidation-${detail.run.period_start}-${detail.run.period_end}-v${detail.run.version}.csv`,
      content: buildCsv(
        ['statement', 'section', 'code', 'name', 'amount'],
        rows,
      ),
    };
  }

  /* ------------------------------- helpers ----------------------------- */

  private async baseCurrency(knex: Knex): Promise<string> {
    const row = await knex('restaurant_profile')
      .withSchema(APP)
      .select<{ currency_code: string }[]>('currency_code')
      .first();

    return row?.currency_code ?? 'JOD';
  }

  /* periods are restaurant-wide: all of them must be closed over the range */
  private async assertPeriodsClosed(
    knex: Knex,
    from: string,
    to: string,
  ): Promise<void> {
    const periods = await knex('acc_periods')
      .withSchema(APP)
      .select<{ start_date: string; end_date: string; status: string }[]>(
        'start_date',
        'end_date',
        'status',
      )
      .where('end_date', '>=', from)
      .where('start_date', '<=', to)
      .orderBy('start_date', 'asc');
    const open = periods.filter((period) => period.status !== 'closed');
    const covered =
      periods.length > 0 &&
      String(periods[0].start_date).slice(0, 10) <= from &&
      String(periods[periods.length - 1].end_date).slice(0, 10) >= to;

    if (open.length > 0 || !covered) {
      throw new ConflictException({
        code: 'PERIOD_NOT_CLOSED',
        message:
          'A posted consolidation needs every accounting period of the range closed. Close them or run it as draft.',
        open_periods: open.map((period) => ({
          start_date: String(period.start_date).slice(0, 10),
          end_date: String(period.end_date).slice(0, 10),
        })),
        range_covered_by_periods: covered,
      });
    }
  }

  /*
   * Net debit / credit per consolidation code and per book. The income
   * statement takes the period only (closing entries left out), the
   * balance sheet everything up to the end date.
   */
  private async ledger(
    knex: Knex,
    bookIds: string[],
    from: string | null,
    to: string,
    kind: 'income' | 'balance',
  ): Promise<LedgerRow[]> {
    const statement = kind === 'income' ? 'income_statement' : 'balance_sheet';
    const params: Knex.Value[] = [bookIds, statement, to];
    let rangeSql = '';

    if (from) {
      rangeSql = `AND e.entry_date >= ? AND e.entry_type <> 'closing'`;
      params.push(from);
    }

    const result = await knex.raw<{ rows: LedgerRow[] }>(
      `SELECT e.book_branch_id,
              COALESCE(a.mother_account_code, a.code) AS ccode,
              MIN(a.name) AS name,
              a.account_type,
              a.statement,
              MIN(a.normal_balance) AS normal_balance,
              COALESCE(SUM(l.debit), 0)::text AS debit,
              COALESCE(SUM(l.credit), 0)::text AS credit
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
         JOIN ${APP}.acc_accounts a ON a.id = l.account_id
        WHERE ${POSTED}
          AND e.book_branch_id = ANY (?::uuid[])
          AND a.statement = ?
          AND e.entry_date <= ?
          ${rangeSql}
        GROUP BY e.book_branch_id, COALESCE(a.mother_account_code, a.code),
                 a.account_type, a.statement`,
      params,
    );

    return result.rows;
  }

  private async eliminationsFor(
    knex: Knex,
    included: string[],
    from: string,
    to: string,
  ): Promise<EliminationDraft[]> {
    const txs = await knex('org_intercompany_transactions')
      .withSchema(APP)
      .select<TxRow[]>(
        'id',
        'from_branch_id',
        'to_branch_id',
        'amount',
        'from_account_id',
        'to_account_id',
      )
      .where({ status: 'posted' })
      .where('entry_date', '>=', from)
      .where('entry_date', '<=', to)
      .whereIn('from_branch_id', included)
      .whereIn('to_branch_id', included)
      .orderBy('created_at', 'asc');

    if (txs.length === 0) return [];

    const accountIds = [
      ...new Set(txs.flatMap((tx) => [tx.from_account_id, tx.to_account_id])),
    ];
    const accounts = await knex('acc_accounts')
      .withSchema(APP)
      .select<
        {
          id: string;
          code: string;
          mother_account_code: string | null;
          statement: string;
        }[]
      >('id', 'code', 'mother_account_code', 'statement')
      .whereIn('id', accountIds);
    const info = new Map<string, AccountInfo>(
      accounts.map((row) => [
        row.id,
        {
          id: row.id,
          ccode: row.mother_account_code ?? row.code,
          statement: row.statement,
        },
      ]),
    );
    const drafts: EliminationDraft[] = [];

    for (const tx of txs) {
      const fromInfo = info.get(tx.from_account_id);
      const toInfo = info.get(tx.to_account_id);

      if (!fromInfo || !toInfo) continue;

      const amount = dec4(tx.amount);
      const pnl =
        fromInfo.statement === 'income_statement' &&
        toInfo.statement === 'income_statement';
      const kind = pnl ? 'pnl' : 'balance_memo';

      /* the giver credited its account, the receiver debited its account */
      drafts.push({
        source_transaction_id: tx.id,
        kind,
        gl_account_id: fromInfo.id,
        branch_id: tx.from_branch_id,
        side: pnl ? 'debit' : 'credit',
        amount,
        ccode: fromInfo.ccode,
      });
      drafts.push({
        source_transaction_id: tx.id,
        kind,
        gl_account_id: toInfo.id,
        branch_id: tx.to_branch_id,
        side: pnl ? 'credit' : 'debit',
        amount,
        ccode: toInfo.ccode,
      });
    }

    return drafts;
  }

  private bucketize(rows: LedgerRow[]): Map<string, Bucket> {
    const buckets = new Map<string, Bucket>();

    for (const row of rows) {
      const key = `${row.account_type}|${row.ccode}`;
      const bucket = buckets.get(key) ?? {
        ccode: row.ccode,
        name: row.name,
        account_type: row.account_type,
        normal_balance: row.normal_balance,
        debit: zero(),
        credit: zero(),
      };

      bucket.debit = bucket.debit.plus(row.debit);
      bucket.credit = bucket.credit.plus(row.credit);
      buckets.set(key, bucket);
    }

    return buckets;
  }

  private section(
    key: string,
    label: string,
    buckets: Bucket[],
    natural: 'debit' | 'credit' | 'by_nature',
  ): StatementSection {
    let total = zero();
    const lines: StatementLine[] = [];

    for (const bucket of buckets.sort((a, b) =>
      a.ccode.localeCompare(b.ccode),
    )) {
      const side =
        natural === 'by_nature'
          ? bucket.normal_balance === 'debit'
            ? 'debit'
            : 'credit'
          : natural;
      const amount =
        side === 'debit'
          ? bucket.debit.minus(bucket.credit)
          : bucket.credit.minus(bucket.debit);

      if (amount.isZero()) continue;

      total = total.plus(amount);
      lines.push({
        code: bucket.ccode,
        name: bucket.name,
        amount: dec4(amount),
      });
    }

    return { key, label, lines, total: dec4(total) };
  }

  private incomeStatement(
    rows: LedgerRow[],
    eliminations: EliminationDraft[],
    names: Map<string, string>,
  ): IncomeStatementData {
    const buckets = this.bucketize(rows);
    let eliminatedRevenue = zero();
    let eliminatedExpenses = zero();

    for (const entry of eliminations) {
      if (entry.kind !== 'pnl') continue;

      for (const bucket of buckets.values()) {
        if (bucket.ccode !== entry.ccode) continue;

        if (entry.side === 'debit') {
          bucket.debit = bucket.debit.plus(entry.amount);
          eliminatedRevenue = eliminatedRevenue.plus(entry.amount);
        } else {
          bucket.credit = bucket.credit.plus(entry.amount);
          eliminatedExpenses = eliminatedExpenses.plus(entry.amount);
        }

        break;
      }
    }

    const all = [...buckets.values()];
    const revenue = this.section(
      'revenue',
      'Revenue',
      all.filter((b) => b.account_type === 'revenue'),
      'credit',
    );
    const expenses = this.section(
      'expenses',
      'Expenses',
      all.filter((b) => b.account_type === 'expense'),
      'debit',
    );
    const other = this.section(
      'other',
      'Other income statement accounts',
      all.filter(
        (b) => b.account_type !== 'revenue' && b.account_type !== 'expense',
      ),
      'by_nature',
    );
    const net = all.reduce(
      (sum, bucket) => sum.plus(bucket.credit).minus(bucket.debit),
      zero(),
    );
    const perBranch = new Map<
      string,
      { revenue: Decimal; expenses: Decimal }
    >();

    for (const row of rows) {
      const entry = perBranch.get(row.book_branch_id) ?? {
        revenue: zero(),
        expenses: zero(),
      };
      const net1 = new Decimal(row.credit).minus(row.debit);

      if (row.account_type === 'revenue') {
        entry.revenue = entry.revenue.plus(net1);
      } else if (row.account_type === 'expense') {
        entry.expenses = entry.expenses.minus(net1);
      }

      perBranch.set(row.book_branch_id, entry);
    }

    return {
      sections: [revenue, expenses, other],
      total_revenue: revenue.total,
      total_expenses: expenses.total,
      net_income: dec4(net),
      eliminated_revenue: dec4(eliminatedRevenue),
      eliminated_expenses: dec4(eliminatedExpenses),
      by_branch: [...perBranch.entries()].map(([branchId, value]) => ({
        branch_id: branchId,
        branch_name: names.get(branchId) ?? branchId,
        revenue: dec4(value.revenue),
        expenses: dec4(value.expenses),
        net_income: dec4(value.revenue.minus(value.expenses)),
      })),
    };
  }

  private balanceSheet(
    rows: LedgerRow[],
    result: LedgerRow[],
  ): BalanceSheetData {
    const all = [...this.bucketize(rows).values()];
    const assets = this.section(
      'assets',
      'Assets',
      all.filter((b) => b.account_type === 'asset'),
      'debit',
    );
    const liabilities = this.section(
      'liabilities',
      'Liabilities',
      all.filter((b) => b.account_type === 'liability'),
      'credit',
    );
    const equity = this.section(
      'equity',
      'Equity',
      all.filter((b) => b.account_type === 'equity'),
      'credit',
    );
    const otherBuckets = all.filter(
      (b) => !['asset', 'liability', 'equity'].includes(b.account_type),
    );
    const other = this.section(
      'other',
      'Other balance sheet accounts',
      otherBuckets,
      'by_nature',
    );
    let otherDebitSide = zero();
    let otherCreditSide = zero();

    for (const bucket of otherBuckets) {
      const net = bucket.debit.minus(bucket.credit);

      if (bucket.normal_balance === 'debit')
        otherDebitSide = otherDebitSide.plus(net);
      else otherCreditSide = otherCreditSide.minus(net);
    }

    /* the result of every income-statement account not yet closed to equity */
    const unclosed = result.reduce(
      (sum, row) => sum.plus(row.credit).minus(row.debit),
      zero(),
    );
    const totalAssets = new Decimal(assets.total).plus(otherDebitSide);
    const totalRight = new Decimal(liabilities.total)
      .plus(equity.total)
      .plus(otherCreditSide)
      .plus(unclosed);

    return {
      assets,
      liabilities,
      equity,
      other,
      unclosed_result: dec4(unclosed),
      currency_translation_difference: '0.0000',
      total_assets: dec4(totalAssets),
      total_liabilities_and_equity: dec4(totalRight),
      difference: dec4(totalAssets.minus(totalRight)),
    };
  }
}
