import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import { PostingService } from '../accounting/journal-entries/posting.service';
import { AuditLogService } from '../system-tools/audit/audit-log.service';

import type {
  CalculateRunDto,
  ListRunsQueryDto,
  SetBranchRateDto,
  UpdateFranchiseSettingsDto,
} from './dto/franchise.dto';

const APP = 'app';
const SOURCE = 'frn_royalty';

export interface BranchRow {
  id: string;
  code: string;
  name: string;
  contract_type: string;
  currency_code: string;
  archived_at: Date | null;
}

export interface RunRow {
  id: string;
  run_no: string;
  branch_id: string;
  period_month: string | Date;
  currency_code: string;
  rate_percent: string;
  pos_net: string;
  sales_net: string;
  net_sales: string;
  fee_amount: string;
  status: 'draft' | 'posted' | 'reversed';
  journal_entry_id: string | null;
  reversal_entry_id: string | null;
  reverse_reason: string | null;
  created_at: Date;
  posted_at: Date | null;
}

export interface SettingsRow {
  royalty_revenue_account_id: string | null;
  receivable_account_id: string | null;
}

export interface AccountRow {
  id: string;
  code: string;
  name: string;
  account_type: string;
  is_postable: boolean;
  is_active: boolean;
  book_branch_id: string;
}

function ymd(value: string | Date): string {
  if (value instanceof Date) {
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');

    return `${value.getFullYear()}-${m}-${d}`;
  }

  return String(value).slice(0, 10);
}

function lastDay(monthStart: string): string {
  const [y, m] = monthStart.split('-').map(Number);

  return ymd(new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10));
}

function fail(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): UnprocessableEntityException {
  return new UnprocessableEntityException({ code, message, ...extra });
}

@Injectable()
export class FranchiseService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly posting: PostingService,
    private readonly auditLog: AuditLogService,
  ) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ settings ------------------------------ */

  async getSettings(): Promise<
    SettingsRow & {
      royalty_revenue_account: AccountRow | null;
      receivable_account: AccountRow | null;
    }
  > {
    const row = await this.db<SettingsRow>('frn_settings')
      .withSchema(APP)
      .first();
    const revenue = row?.royalty_revenue_account_id
      ? await this.account(row.royalty_revenue_account_id)
      : null;
    const receivable = row?.receivable_account_id
      ? await this.account(row.receivable_account_id)
      : null;

    return {
      royalty_revenue_account_id: row?.royalty_revenue_account_id ?? null,
      receivable_account_id: row?.receivable_account_id ?? null,
      royalty_revenue_account: revenue ?? null,
      receivable_account: receivable ?? null,
    };
  }

  private async account(id: string): Promise<AccountRow | undefined> {
    return this.db<AccountRow>('acc_accounts')
      .withSchema(APP)
      .select(
        'id',
        'code',
        'name',
        'account_type',
        'is_postable',
        'is_active',
        'book_branch_id',
      )
      .where({ id })
      .first();
  }

  async updateSettings(dto: UpdateFranchiseSettingsDto, actor: string) {
    const motherBook = await this.db('acc_books')
      .withSchema(APP)
      .select('branch_id')
      .where({ is_mother: true })
      .first<{ branch_id: string } | undefined>();
    const patch: Record<string, unknown> = {
      updated_at: this.db.fn.now(),
      updated_by: actor,
    };

    const check = async (
      id: string | null | undefined,
      type: 'revenue' | 'asset',
      key: string,
    ) => {
      if (id === undefined) return;

      if (id !== null) {
        const acc = await this.account(id);

        if (
          !acc ||
          !acc.is_active ||
          !acc.is_postable ||
          acc.account_type !== type ||
          acc.book_branch_id !== motherBook?.branch_id
        ) {
          throw fail(
            'FRN_INVALID_ACCOUNT',
            `The account must be an active postable ${type} account of the mother book.`,
            { field: key },
          );
        }
      }

      patch[key] = id;
    };

    await check(
      dto.royalty_revenue_account_id,
      'revenue',
      'royalty_revenue_account_id',
    );
    await check(dto.receivable_account_id, 'asset', 'receivable_account_id');
    await this.db('frn_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .update(patch);
    await this.auditLog.record({
      module: 'FRN',
      action: 'franchise.settings_updated',
      entityType: 'frn_settings',
      entityId: '1',
      actorUserId: actor,
      details: dto,
    });

    return this.getSettings();
  }

  /* ------------------------------- rates -------------------------------- */

  private async franchiseBranch(
    branchId: string,
    trx?: Knex.Transaction,
  ): Promise<BranchRow> {
    const branch = await (trx ?? this.db)<BranchRow>('branches')
      .withSchema(APP)
      .select(
        'id',
        'code',
        'name',
        'contract_type',
        'currency_code',
        'archived_at',
      )
      .where({ id: branchId })
      .first();

    if (!branch)
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found.',
      });

    if (branch.contract_type !== 'franchise') {
      throw fail(
        'BRANCH_NOT_FRANCHISE',
        'Royalty applies to franchise branches only.',
      );
    }

    return branch;
  }

  async listRates(branchId: string) {
    await this.franchiseBranch(branchId);

    return this.db('frn_branch_rates')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .orderBy('effective_from', 'desc');
  }

  async setRate(branchId: string, dto: SetBranchRateDto, actor: string) {
    await this.franchiseBranch(branchId);

    const today = new Date().toISOString().slice(0, 10);

    if (dto.effective_from < today.slice(0, 7) + '-01') {
      throw fail(
        'FRN_RATE_BACKDATED',
        'A new rate cannot start before the current month.',
      );
    }

    const clash = (await this.db('frn_branch_rates')
      .withSchema(APP)
      .where({ branch_id: branchId, effective_from: dto.effective_from })
      .first()) as { id: string } | undefined;

    if (clash)
      throw new ConflictException({
        code: 'FRN_RATE_DATE_EXISTS',
        message: 'A rate already starts on this date.',
      });

    const [row] = (await this.db('frn_branch_rates')
      .withSchema(APP)
      .insert({
        branch_id: branchId,
        rate_percent: dto.rate_percent,
        effective_from: dto.effective_from,
        reason: dto.reason ?? null,
        created_by: actor,
      })
      .returning('*')) as Array<{ id: string } & Record<string, unknown>>;

    await this.auditLog.record({
      module: 'FRN',
      action: 'franchise.rate_set',
      entityType: 'frn_branch_rate',
      entityId: row.id,
      actorUserId: actor,
      branchId,
      details: {
        rate_percent: dto.rate_percent,
        effective_from: dto.effective_from,
        reason: dto.reason ?? null,
      },
    });

    return row;
  }

  private async rateOn(
    trx: Knex,
    branchId: string,
    date: string,
  ): Promise<string | null> {
    const row = await trx('frn_branch_rates')
      .withSchema(APP)
      .select('rate_percent')
      .where({ branch_id: branchId })
      .where('effective_from', '<=', date)
      .orderBy('effective_from', 'desc')
      .first<{ rate_percent: string } | undefined>();

    return row?.rate_percent ?? null;
  }

  /* -------------------------------- runs -------------------------------- */

  private async netSales(
    trx: Knex,
    branchId: string,
    from: string,
    to: string,
  ) {
    const sum = async (q: Knex.QueryBuilder): Promise<Decimal> => {
      const r = (await q) as { v: string | null }[];

      return new Decimal(r[0]?.v ?? 0);
    };

    const posSold = await sum(
      trx('pos_invoices')
        .withSchema(APP)
        .where({ branch_id: branchId })
        .whereBetween('business_date', [from, to])
        .select(trx.raw('COALESCE(SUM(subtotal - discount_total),0) AS v')),
    );
    const posRefunded = await sum(
      trx('pos_refunds')
        .withSchema(APP)
        .where({ branch_id: branchId, status: 'completed' })
        .whereBetween('business_date', [from, to])
        .select(trx.raw('COALESCE(SUM(net_amount),0) AS v')),
    );
    const salSold = await sum(
      trx('sal_invoices')
        .withSchema(APP)
        .where({ branch_id: branchId, status: 'posted' })
        .whereBetween('invoice_date', [from, to])
        .select(trx.raw('COALESCE(SUM(subtotal_amount),0) AS v')),
    );
    const salCredited = await sum(
      trx('sal_credit_notes')
        .withSchema(APP)
        .where({ branch_id: branchId, status: 'posted' })
        .whereBetween('credit_date', [from, to])
        .select(trx.raw('COALESCE(SUM(subtotal_amount),0) AS v')),
    );

    return {
      pos: posSold.minus(posRefunded),
      sales: salSold.minus(salCredited),
    };
  }

  async calculate(dto: CalculateRunDto, actor: string) {
    const monthStart = `${dto.period_month}-01`;
    const end = lastDay(monthStart);
    const currentMonth = new Date().toISOString().slice(0, 7);

    if (dto.period_month > currentMonth)
      throw fail('FRN_FUTURE_PERIOD', 'The period has not started yet.');

    return this.db.transaction(async (trx) => {
      const branch = await this.franchiseBranch(dto.branch_id, trx);
      const rate = await this.rateOn(trx, branch.id, end);

      if (rate === null)
        throw fail(
          'FRN_RATE_MISSING',
          'Set the royalty % of this branch first.',
        );

      const existing = await trx<RunRow>('frn_royalty_runs')
        .withSchema(APP)
        .where({ branch_id: branch.id, period_month: monthStart })
        .whereNot({ status: 'reversed' })
        .first();

      if (existing && existing.status === 'posted') {
        throw new ConflictException({
          code: 'FRN_RUN_ALREADY_POSTED',
          message: 'This month is already posted. Reverse it first.',
          run_id: existing.id,
        });
      }

      const net = await this.netSales(trx, branch.id, monthStart, end);
      const total = net.pos.plus(net.sales);
      const base = total.lt(0) ? new Decimal(0) : total;
      const fee = base
        .times(rate)
        .div(100)
        .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      const values = {
        currency_code: branch.currency_code,
        rate_percent: rate,
        pos_net: net.pos.toFixed(4),
        sales_net: net.sales.toFixed(4),
        net_sales: base.toFixed(4),
        fee_amount: fee.toFixed(4),
      };

      if (existing) {
        const [row] = (await trx('frn_royalty_runs')
          .withSchema(APP)
          .where({ id: existing.id })
          .update(values)
          .returning('*')) as RunRow[];

        return this.view(row, branch);
      }

      const count = await trx('frn_royalty_runs')
        .withSchema(APP)
        .count<{ c: string }[]>('* as c');
      const runNo = `FRN-${dto.period_month.replace('-', '')}-${branch.code}-${String(Number(count[0]?.c ?? 0) + 1).padStart(4, '0')}`;
      const [row] = (await trx('frn_royalty_runs')
        .withSchema(APP)
        .insert({
          run_no: runNo,
          branch_id: branch.id,
          period_month: monthStart,
          created_by: actor,
          ...values,
        })
        .returning('*')) as RunRow[];

      return this.view(row, branch);
    });
  }

  private view(run: RunRow, branch?: BranchRow) {
    return {
      ...run,
      period_month: ymd(run.period_month).slice(0, 7),
      branch_name: branch?.name ?? null,
      branch_code: branch?.code ?? null,
    };
  }

  async list(query: ListRunsQueryDto) {
    const rows: unknown = await this.db('frn_royalty_runs as r')
      .withSchema(APP)
      .join('branches as b', 'b.id', 'r.branch_id')
      .select('r.*', 'b.name as branch_name', 'b.code as branch_code')
      .modify((q) => {
        if (query.branch_id) void q.where('r.branch_id', query.branch_id);
        if (query.status) void q.where('r.status', query.status);
        if (query.period_month)
          void q.where('r.period_month', `${query.period_month}-01`);
      })
      .orderBy('r.period_month', 'desc')
      .orderBy('b.code', 'asc');

    return (
      rows as (RunRow & { branch_name: string; branch_code: string })[]
    ).map((r) => ({ ...r, period_month: ymd(r.period_month).slice(0, 7) }));
  }

  async get(id: string) {
    const run = await this.db<RunRow>('frn_royalty_runs')
      .withSchema(APP)
      .where({ id })
      .first();

    if (!run)
      throw new NotFoundException({
        code: 'FRN_RUN_NOT_FOUND',
        message: 'Royalty run not found.',
      });

    const branch = await this.db<BranchRow>('branches')
      .withSchema(APP)
      .where({ id: run.branch_id })
      .first();

    return this.view(run, branch);
  }

  async remove(id: string) {
    const run = await this.get(id);

    if (run.status !== 'draft')
      throw new ConflictException({
        code: 'FRN_RUN_NOT_DRAFT',
        message: 'Only a draft can be deleted.',
      });

    await this.db('frn_royalty_runs').withSchema(APP).where({ id }).del();

    return { deleted: true };
  }

  async post(id: string, actor: string) {
    return this.db.transaction(async (trx) => {
      const run = await trx<RunRow>('frn_royalty_runs')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .first();

      if (!run)
        throw new NotFoundException({
          code: 'FRN_RUN_NOT_FOUND',
          message: 'Royalty run not found.',
        });

      if (run.status !== 'draft')
        throw new ConflictException({
          code: 'FRN_RUN_NOT_DRAFT',
          message: 'Only a draft can be posted.',
        });

      const fee = new Decimal(run.fee_amount);

      if (fee.lte(0))
        throw fail('FRN_NOTHING_TO_POST', 'The royalty of this month is zero.');

      const settings = await trx<SettingsRow>('frn_settings')
        .withSchema(APP)
        .first();

      if (
        !settings?.receivable_account_id ||
        !settings.royalty_revenue_account_id
      ) {
        throw fail(
          'FRN_ACCOUNTS_NOT_SET',
          'Set the receivable and the royalty revenue accounts first.',
        );
      }

      const branch = await this.franchiseBranch(run.branch_id, trx);
      const monthStart = ymd(run.period_month);
      const entry = await this.posting.postEntry(
        trx,
        {
          entry_date: lastDay(monthStart),
          entry_type: 'manual',
          description: `Franchise royalty ${monthStart.slice(0, 7)} - ${branch.code}`,
          source_module: SOURCE,
          source_event_id: `post:${run.id}`,
          amounts_in: 'branch_currency',
          lines: [
            {
              account_id: settings.receivable_account_id,
              branch_id: branch.id,
              debit: fee.toFixed(4),
              description: `Royalty ${run.run_no}`,
            },
            {
              account_id: settings.royalty_revenue_account_id,
              branch_id: branch.id,
              credit: fee.toFixed(4),
              description: `Royalty ${run.run_no}`,
            },
          ],
        },
        actor,
      );

      await trx('frn_royalty_runs').withSchema(APP).where({ id }).update({
        status: 'posted',
        journal_entry_id: entry.id,
        posted_at: trx.fn.now(),
        posted_by: actor,
      });
      await this.auditLog.record(
        {
          module: 'FRN',
          action: 'franchise.run_posted',
          entityType: 'frn_royalty_run',
          entityId: id,
          actorUserId: actor,
          branchId: branch.id,
          details: { fee: fee.toFixed(4), entry_id: entry.id },
        },
        trx,
      );

      return this.view(
        { ...run, status: 'posted', journal_entry_id: entry.id },
        branch,
      );
    });
  }

  async reverse(id: string, reason: string, actor: string) {
    return this.db.transaction(async (trx) => {
      const run = await trx<RunRow>('frn_royalty_runs')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .first();

      if (!run)
        throw new NotFoundException({
          code: 'FRN_RUN_NOT_FOUND',
          message: 'Royalty run not found.',
        });

      if (run.status !== 'posted')
        throw new ConflictException({
          code: 'FRN_RUN_NOT_POSTED',
          message: 'Only a posted run can be reversed.',
        });

      const settings = await trx<SettingsRow>('frn_settings')
        .withSchema(APP)
        .first();
      const fee = new Decimal(run.fee_amount);

      if (
        !settings?.receivable_account_id ||
        !settings.royalty_revenue_account_id
      ) {
        throw fail(
          'FRN_ACCOUNTS_NOT_SET',
          'Set the receivable and the royalty revenue accounts first.',
        );
      }

      const original = await trx('acc_journal_entries')
        .withSchema(APP)
        .select('id')
        .where({ id: run.journal_entry_id })
        .first<{ id: string } | undefined>();
      const entry = await this.posting.postEntry(
        trx,
        {
          entry_date: new Date().toISOString().slice(0, 10),
          entry_type: 'reversal',
          description: `Reversal of franchise royalty ${run.run_no}`,
          source_module: SOURCE,
          source_event_id: `reverse:${run.id}`,
          reverses_entry_id: original?.id ?? null,
          amounts_in: 'branch_currency',
          lines: [
            {
              account_id: settings.royalty_revenue_account_id,
              branch_id: run.branch_id,
              debit: fee.toFixed(4),
              description: `Reversal ${run.run_no}`,
            },
            {
              account_id: settings.receivable_account_id,
              branch_id: run.branch_id,
              credit: fee.toFixed(4),
              description: `Reversal ${run.run_no}`,
            },
          ],
        },
        actor,
      );

      await trx('frn_royalty_runs').withSchema(APP).where({ id }).update({
        status: 'reversed',
        reversal_entry_id: entry.id,
        reverse_reason: reason,
        reversed_at: trx.fn.now(),
        reversed_by: actor,
      });
      await this.auditLog.record(
        {
          module: 'FRN',
          action: 'franchise.run_reversed',
          entityType: 'frn_royalty_run',
          entityId: id,
          actorUserId: actor,
          branchId: run.branch_id,
          details: { reason, entry_id: entry.id },
        },
        trx,
      );

      return {
        ...this.view({
          ...run,
          status: 'reversed',
          reversal_entry_id: entry.id,
          reverse_reason: reason,
        }),
      };
    });
  }
}
