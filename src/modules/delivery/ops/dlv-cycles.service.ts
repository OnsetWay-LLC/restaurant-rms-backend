import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import type { MappingKey } from '../../accounting/accounting.constants';
import { DeliveryAccountsService } from '../../accounting/delivery-accounts/delivery-accounts.service';
import { JournalEntriesService } from '../../accounting/journal-entries/journal-entries.service';
import type { PostingLineInput } from '../../accounting/journal-entries/journal-entries.types';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService as AccountMappingsService } from '../../accounting/mappings/mappings.service';
import { first, many, S } from '../delivery.db';

import type {
  AgingQueryDto,
  AllocatePayoutDto,
  ClassifyResidualDto,
  CreatePayoutDto,
  ListCyclesQueryDto,
} from './dto/ops.dto';
import {
  applyScope,
  businessToday,
  d,
  fail,
  loadSettings,
  m4,
  pageOf,
} from './ops.common';
import type { Page, Trx } from './ops.common';

export interface CycleRow {
  id: string;
  cycle_no: string;
  provider_id: string;
  branch_id: string;
  period_from: string;
  period_to: string;
  currency_code: string;
  status: string;
  collection_status: string;
  gross_total: string;
  commission_total: string;
  tax_total: string;
  promo_total: string;
  other_total: string;
  net_receivable: string;
  allocated_total: string;
  residual_written_off: string;
  due_date: string | null;
  journal_entry_id: string | null;
  [key: string]: unknown;
}

interface StLine {
  id: string;
  statement_id: string;
  line_type: string;
  gross_amount: string;
  commission_amount: string;
  commission_tax: string;
  promo_amount: string;
  fee_amount: string;
  net_amount: string;
  match_status: string;
  classification: string | null;
}

interface JeLine {
  account: string;
  key: string;
  amount: Decimal;
  description: string;
}

const INCLUDED = ['matched', 'accepted', 'written_off'];

@Injectable()
export class DlvCyclesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly posting: PostingService,
    private readonly mappings: AccountMappingsService,
    private readonly deliveryAccounts: DeliveryAccountsService,
    private readonly journals: JournalEntriesService,
  ) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ reads ----------------------------- */

  async list(
    query: ListCyclesQueryDto,
    scope: DataScope,
  ): Promise<Page<CycleRow>> {
    const { page, limit, offset } = pageOf(query.page, query.limit);
    const base = this.db.from(`${S}.dlv_cycles as c`);

    applyScope(base, scope, 'c.branch_id');
    if (query.provider_id) void base.where('c.provider_id', query.provider_id);
    if (query.branch_id) void base.where('c.branch_id', query.branch_id);
    if (query.status) void base.whereIn('c.status', query.status.split(','));

    const total = await first<{ count: string }>(
      base.clone().count('c.id as count'),
    );
    const items = await many<CycleRow>(
      base
        .clone()
        .select('c.*')
        .orderBy('c.period_to', 'desc')
        .limit(limit)
        .offset(offset),
    );

    return { items, total: Number(total?.count ?? 0), page, limit };
  }

  async load(
    id: string,
    scope: DataScope,
    db: Knex | Trx = this.db,
  ): Promise<CycleRow> {
    const row = await first<CycleRow>(
      db.from(`${S}.dlv_cycles`).select('*').where({ id }),
    );

    if (!row)
      throw new NotFoundException({
        code: 'DLV_CYCLE_NOT_FOUND',
        message: 'Cycle was not found.',
      });

    assertBranchInScope(scope, row.branch_id);

    return row;
  }

  async get(id: string, scope: DataScope) {
    const cycle = await this.load(id, scope);

    return {
      ...cycle,
      outstanding_amount: m4(
        d(cycle.net_receivable)
          .minus(cycle.allocated_total)
          .minus(cycle.residual_written_off),
      ),
      statements: await many<Record<string, unknown>>(
        this.db
          .from(`${S}.dlv_statements`)
          .select('*')
          .where({ cycle_id: id })
          .whereNull('voided_at'),
      ),
      allocations: await many<Record<string, unknown>>(
        this.db
          .from(`${S}.dlv_payout_allocations`)
          .select('*')
          .where({ cycle_id: id })
          .orderBy('created_at'),
      ),
    };
  }

  /* system vs statement vs bank, in one view */
  async threeWay(id: string, scope: DataScope) {
    const cycle = await this.load(id, scope);
    const sys = await first<{ expected: string | null; n: string }>(
      this.db
        .from(`${S}.dlv_platform_orders`)
        .where({
          provider_id: cycle.provider_id,
          branch_id: cycle.branch_id,
          status: 'delivered',
        })
        .whereBetween('business_date', [cycle.period_from, cycle.period_to])
        .sum({ expected: 'expected_net_payout' })
        .count({ n: 'id' }),
    );

    return {
      cycle_id: id,
      system: {
        orders: Number(sys?.n ?? 0),
        expected_net: m4(sys?.expected ?? 0),
      },
      statement: { net: cycle.net_receivable },
      bank: {
        allocated: cycle.allocated_total,
        residual_written_off: cycle.residual_written_off,
      },
      statement_vs_system: m4(
        d(cycle.net_receivable).minus(sys?.expected ?? 0),
      ),
      outstanding: m4(
        d(cycle.net_receivable)
          .minus(cycle.allocated_total)
          .minus(cycle.residual_written_off),
      ),
    };
  }

  /* ------------------------------ journal ----------------------------- */

  private async lines(
    cycleId: string,
    db: Knex | Trx = this.db,
  ): Promise<StLine[]> {
    return many<StLine>(
      db
        .from(`${S}.dlv_statement_lines as l`)
        .join(`${S}.dlv_statements as s`, 's.id', 'l.statement_id')
        .where({ 's.cycle_id': cycleId })
        .whereNull('s.voided_at')
        .select('l.*'),
    );
  }

  private async account(
    db: Trx | Knex,
    key: MappingKey,
    branchId: string,
  ): Promise<string> {
    return this.mappings.resolveAccountId(key, branchId, db as Trx);
  }

  /*
   * Builds the entry. Receivable is credited by the charges the platform
   * kept (commission, tax, promo/fees, other); the net stays on the
   * receivable until the bank receipt arrives.
   */
  private async build(cycle: CycleRow, lines: StLine[], db: Trx | Knex) {
    const included = lines.filter((l) => INCLUDED.includes(l.match_status));
    const pending = lines.filter(
      (l) =>
        !INCLUDED.includes(l.match_status) &&
        !['excluded', 'disputed'].includes(l.match_status),
    );
    const accounts = await this.deliveryAccounts.requireForBranch(
      db as Trx,
      cycle.provider_id,
      cycle.branch_id,
      null,
    );
    const buckets = new Map<string, JeLine>();
    const add = (
      key: string,
      account: string,
      amount: Decimal,
      description: string,
    ) => {
      if (amount.isZero()) return;

      const cur = buckets.get(key);

      buckets.set(key, {
        account,
        key,
        amount: (cur?.amount ?? d(0)).plus(amount),
        description,
      });
    };
    let gross = d(0);
    let comm = d(0);
    let tax = d(0);
    let promo = d(0);
    let other = d(0);
    let net = d(0);
    const vat = await this.account(db, 'input_vat', cycle.branch_id);
    const promoAcc = await this.account(
      db,
      'discount_promotions',
      cycle.branch_id,
    );

    for (const l of included) {
      const charges = d(l.gross_amount).minus(l.net_amount);
      const residual = charges
        .minus(l.commission_amount)
        .minus(l.commission_tax)
        .minus(l.promo_amount)
        .minus(l.fee_amount);

      gross = gross.plus(l.gross_amount);
      comm = comm.plus(l.commission_amount);
      tax = tax.plus(l.commission_tax);
      promo = promo.plus(l.promo_amount).plus(l.fee_amount);
      other = other.plus(residual);
      net = net.plus(l.net_amount);

      add(
        'commission',
        accounts.commission_expense_account_id,
        d(l.commission_amount),
        'Platform commission',
      );
      add('vat', vat, d(l.commission_tax), 'Input tax on commission');
      add(
        'promo',
        promoAcc,
        d(l.promo_amount).plus(l.fee_amount),
        'Restaurant share of promotions and fees',
      );

      if (!residual.isZero()) {
        if (l.match_status === 'written_off') {
          add(
            'writeoff',
            await this.account(db, 'bad_debt_expense', cycle.branch_id),
            residual,
            'Written-off platform difference',
          );
        } else if (l.classification === 'rounding') {
          add(
            'rounding',
            await this.account(
              db,
              residual.gt(0) ? 'cash_short' : 'cash_over',
              cycle.branch_id,
            ),
            residual,
            'Rounding',
          );
        } else {
          add(
            'other',
            accounts.commission_expense_account_id,
            residual,
            'Other platform charges',
          );
        }
      }
    }

    const statements = await many<{
      declared_payout: string | null;
      lines_net_total: string;
      balance_diff: string | null;
    }>(
      db
        .from(`${S}.dlv_statements`)
        .select('declared_payout', 'lines_net_total', 'balance_diff')
        .where({ cycle_id: cycle.id })
        .whereNull('voided_at'),
    );
    let roundingDiff = d(0);

    for (const st of statements)
      roundingDiff = roundingDiff.plus(st.balance_diff ?? 0);

    if (!roundingDiff.isZero()) {
      add(
        'declared_rounding',
        await this.account(
          db,
          roundingDiff.gt(0) ? 'cash_short' : 'cash_over',
          cycle.branch_id,
        ),
        roundingDiff,
        'Difference to the declared payout',
      );
      net = net.minus(roundingDiff);
    }

    const out: PostingLineInput[] = [];
    let debits = d(0);
    let credits = d(0);

    for (const b of buckets.values()) {
      if (b.amount.gt(0)) {
        out.push({
          account_id: b.account,
          branch_id: cycle.branch_id,
          debit: m4(b.amount),
          description: b.description,
        });
        debits = debits.plus(b.amount);
      } else {
        out.push({
          account_id: b.account,
          branch_id: cycle.branch_id,
          credit: m4(b.amount.abs()),
          description: b.description,
        });
        credits = credits.plus(b.amount.abs());
      }
    }

    const balance = debits.minus(credits);

    if (!balance.isZero()) {
      out.push(
        balance.gt(0)
          ? {
              account_id: accounts.receivable_account_id,
              branch_id: cycle.branch_id,
              credit: m4(balance),
              description: `Settlement ${cycle.cycle_no}`,
            }
          : {
              account_id: accounts.receivable_account_id,
              branch_id: cycle.branch_id,
              debit: m4(balance.abs()),
              description: `Settlement ${cycle.cycle_no}`,
            },
      );
    }

    return {
      lines: out,
      totals: { gross, comm, tax, promo, other, net },
      pending_lines: pending.length,
      included_lines: included.length,
      unbalanced_statements: statements.filter(
        (s) => s.balance_diff && d(s.balance_diff).abs().gt(0),
      ).length,
    };
  }

  async preview(id: string, scope: DataScope) {
    const cycle = await this.load(id, scope);
    const built = await this.build(cycle, await this.lines(id), this.db);
    const dr = built.lines.reduce((s, l) => s.plus(l.debit ?? 0), d(0));
    const cr = built.lines.reduce((s, l) => s.plus(l.credit ?? 0), d(0));

    return {
      cycle_id: id,
      entry_date: this.entryDate(cycle),
      lines: built.lines,
      total_debit: m4(dr),
      total_credit: m4(cr),
      balanced: dr.minus(cr).abs().lt(0.0001),
      totals: Object.fromEntries(
        Object.entries(built.totals).map(([k, v]) => [k, m4(v)]),
      ),
      blocking: { pending_lines: built.pending_lines },
    };
  }

  private entryDate(cycle: CycleRow): string {
    const today = new Date().toISOString().slice(0, 10);

    return cycle.period_to < today ? cycle.period_to : today;
  }

  async post(
    id: string,
    scope: DataScope,
    user: AuthenticatedUserContext,
    idempotencyKey?: string,
  ) {
    const settings = await loadSettings(this.db);

    await this.db.transaction(async (trx) => {
      const locked = await first<CycleRow>(
        trx.from(`${S}.dlv_cycles`).select('*').where({ id }).forUpdate(),
      );

      if (!locked)
        throw new NotFoundException({
          code: 'DLV_CYCLE_NOT_FOUND',
          message: 'Cycle was not found.',
        });

      assertBranchInScope(scope, locked.branch_id);

      if (locked.status === 'posted' || locked.status === 'closed') return; // idempotent: one active entry (BR-17)

      if (locked.status === 'voided')
        fail('DLV_CYCLE_VOIDED', 'The cycle was voided.');

      const lines = await this.lines(id, trx);

      if (lines.length === 0)
        fail('DLV_CYCLE_EMPTY', 'The cycle has no statement lines.');

      const built = await this.build(locked, lines, trx);

      if (built.pending_lines > 0) {
        fail(
          'DLV_CYCLE_HAS_OPEN_ITEMS',
          'Some statement lines are not matched or classified yet.',
          {
            pending_lines: built.pending_lines,
          },
        );
      }

      const statements = await many<{ balance_diff: string | null }>(
        trx
          .from(`${S}.dlv_statements`)
          .select('balance_diff')
          .where({ cycle_id: id })
          .whereNull('voided_at'),
      );

      for (const st of statements) {
        if (
          st.balance_diff &&
          d(st.balance_diff).abs().gt(settings.rounding_tolerance)
        ) {
          fail(
            'DLV_SETTLEMENT_UNBALANCED',
            'A statement is out of balance beyond the rounding tolerance.',
            {
              difference: st.balance_diff,
              tolerance: settings.rounding_tolerance,
            },
          );
        }
      }

      let entryId: string | null = null;

      if (built.lines.length > 0) {
        const entry = await this.posting.postEntry(
          trx,
          {
            entry_date: this.entryDate(locked),
            entry_type: 'manual',
            description: `Delivery settlement ${locked.cycle_no}`,
            source_module: 'dlv_cycle',
            source_event_id: locked.id,
            amounts_in: 'branch_currency',
            lines: built.lines,
          },
          user.claims.sub,
        );

        entryId = entry.id;
      }

      const terms = await first<{ settlement_grace_days: number }>(
        trx
          .from(`${S}.dlv_provider_terms`)
          .select('settlement_grace_days')
          .where({ provider_id: locked.provider_id })
          .where('effective_from', '<=', locked.period_to)
          .orderBy('effective_from', 'desc'),
      );
      const due = await this.dueDate(
        trx,
        locked.period_to,
        terms?.settlement_grace_days ?? 0,
      );

      await trx('dlv_cycles')
        .withSchema(S)
        .where({ id })
        .update({
          status: 'posted',
          gross_total: m4(built.totals.gross),
          commission_total: m4(built.totals.comm),
          tax_total: m4(built.totals.tax),
          promo_total: m4(built.totals.promo),
          other_total: m4(built.totals.other),
          net_receivable: m4(built.totals.net),
          journal_entry_id: entryId,
          due_date: due,
          posted_at: new Date(),
          posted_by: user.claims.sub,
          post_idempotency_key: idempotencyKey?.trim() || null,
          collection_status: built.totals.net.lte(0) ? 'paid' : 'unpaid',
        });
      await trx.raw(
        `UPDATE ${S}.dlv_platform_orders SET settlement_status = 'settled'
          WHERE external_order_id IN (SELECT l.external_order_id FROM ${S}.dlv_statement_lines l
                                       JOIN ${S}.dlv_statements s ON s.id = l.statement_id
                                      WHERE s.cycle_id = ? AND l.match_status = ANY(?))
            AND provider_id = ?`,
        [id, INCLUDED, locked.provider_id],
      );
    });

    return this.get(id, scope);
  }

  /* BR-DLV-22: due date from the contract terms, moved to the next banking day */
  async dueDate(
    db: Knex | Trx,
    from: string,
    graceDays: number,
  ): Promise<string> {
    const settings = await loadSettings(db);
    const holidays = new Set(
      (
        await many<{ holiday_date: string }>(
          db
            .from(`${S}.dlv_holidays`)
            .select(db.raw('holiday_date::text AS holiday_date')),
        )
      ).map((h) => h.holiday_date),
    );
    const date = new Date(`${from}T00:00:00Z`);

    date.setUTCDate(date.getUTCDate() + graceDays);

    for (let i = 0; i < 30; i += 1) {
      const iso = date.toISOString().slice(0, 10);

      if (
        !settings.weekend_days.includes(date.getUTCDay()) &&
        !holidays.has(iso)
      )
        return iso;

      date.setUTCDate(date.getUTCDate() + 1);
    }

    return date.toISOString().slice(0, 10);
  }

  /* correction = reverse entry, never an edit (BR-DLV-17/24) */
  async reverse(
    id: string,
    reason: string,
    scope: DataScope,
    user: AuthenticatedUserContext,
  ) {
    const cycle = await this.load(id, scope);

    if (cycle.status === 'closed') {
      throw new ConflictException({
        code: 'DLV_CYCLE_LOCKED_PERIOD',
        message: 'The cycle is closed.',
      });
    }

    if (cycle.status !== 'posted')
      fail('DLV_CYCLE_NOT_POSTED', 'The cycle is not posted.');

    const live = await first<{ n: string }>(
      this.db
        .from(`${S}.dlv_payout_allocations`)
        .count('id as n')
        .where({ cycle_id: id })
        .whereNull('voided_at'),
    );

    if (Number(live?.n ?? 0) > 0) {
      fail(
        'DLV_CYCLE_HAS_ALLOCATIONS',
        'Void the bank allocations of this cycle first.',
      );
    }

    let reversed: string | null = null;

    if (cycle.journal_entry_id) {
      const rev = await this.journals.reverseEntry(
        cycle.journal_entry_id,
        { reason },
        user,
      );

      reversed = rev.id;
    }

    await this.db.transaction(async (trx) => {
      await trx('dlv_cycles').withSchema(S).where({ id }).update({
        status: 'open',
        journal_entry_id: null,
        reversed_entry_id: reversed,
        posted_at: null,
        due_date: null,
        net_receivable: '0.0000',
      });
      await trx.raw(
        `UPDATE ${S}.dlv_platform_orders SET settlement_status = 'matched'
          WHERE settlement_status = 'settled' AND provider_id = ?
            AND external_order_id IN (SELECT l.external_order_id FROM ${S}.dlv_statement_lines l
                                      JOIN ${S}.dlv_statements s ON s.id = l.statement_id WHERE s.cycle_id = ?)`,
        [cycle.provider_id, id],
      );
    });

    return this.get(id, scope);
  }

  /* ------------------------------ bank receipts ----------------------------- */

  async createPayout(
    dto: CreatePayoutDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    let amount = dto.amount !== undefined ? d(dto.amount) : null;
    let bankAccount = dto.bank_account_id ?? null;
    let date = dto.received_date ?? null;
    let reference = dto.reference ?? null;

    if (dto.bank_statement_line_id) {
      const line = await first<{
        id: string;
        amount: string;
        bank_account_id: string;
        txn_date: string;
        reference: string | null;
      }>(
        this.db
          .from(`${S}.bnk_statement_lines`)
          .select(
            'id',
            'amount',
            'bank_account_id',
            this.db.raw('txn_date::text AS txn_date'),
            'reference',
          )
          .where({ id: dto.bank_statement_line_id }),
      );

      if (!line)
        throw new NotFoundException({
          code: 'BANK_LINE_NOT_FOUND',
          message: 'Bank statement line was not found.',
        });
      if (d(line.amount).lte(0))
        fail('DLV_BANK_LINE_NOT_CREDIT', 'The bank line is not a deposit.');

      amount = amount ?? d(line.amount);

      if (amount.gt(line.amount))
        fail(
          'DLV_PAYOUT_EXCEEDS_BANK_LINE',
          'The amount is more than the bank line.',
        );

      bankAccount = line.bank_account_id;
      date = date ?? line.txn_date;
      reference = reference ?? line.reference;
    }

    if (!amount)
      fail(
        'DLV_PAYOUT_AMOUNT_REQUIRED',
        'Send amount or bank_statement_line_id.',
      );

    const branch = await first<{ currency_code: string }>(
      this.db
        .from(`${S}.dlv_provider_branches as pb`)
        .join(`${S}.branches as b`, 'b.id', 'pb.branch_id')
        .select('b.currency_code')
        .where('pb.provider_id', dto.provider_id)
        .limit(1),
    );
    const [row] = await this.db('dlv_payouts')
      .withSchema(S)
      .insert({
        provider_id: dto.provider_id,
        bank_statement_line_id: dto.bank_statement_line_id ?? null,
        bank_account_id: bankAccount,
        received_date: date ?? (await businessToday(this.db)),
        amount: m4(amount),
        reference,
        currency_code: dto.currency_code ?? branch?.currency_code ?? 'JOD',
        created_by: user.claims.sub,
      })
      .returning<{ id: string }[]>('id');

    void scope;

    return this.getPayout(row.id);
  }

  async getPayout(id: string) {
    const payout = await first<Record<string, unknown> & { amount: string }>(
      this.db.from(`${S}.dlv_payouts`).select('*').where({ id }),
    );

    if (!payout)
      throw new NotFoundException({
        code: 'DLV_PAYOUT_NOT_FOUND',
        message: 'Payout was not found.',
      });

    const allocated = await first<{ s: string | null }>(
      this.db
        .from(`${S}.dlv_payout_allocations`)
        .sum({ s: 'amount' })
        .where({ payout_id: id })
        .whereNull('voided_at'),
    );

    return {
      ...payout,
      allocated: m4(allocated?.s ?? 0),
      unallocated: m4(d(payout.amount).minus(allocated?.s ?? 0)),
    };
  }

  async payouts(providerId: string | undefined) {
    const base = this.db
      .from(`${S}.dlv_payouts`)
      .select('id')
      .orderBy('received_date', 'desc')
      .limit(200);

    if (providerId) void base.where({ provider_id: providerId });

    const ids = await many<{ id: string }>(base);

    return Promise.all(ids.map((i) => this.getPayout(i.id)));
  }

  /* BR-DLV-20: many-to-many, never more than the payout nor the cycle net */
  async allocate(
    payoutId: string,
    dto: AllocatePayoutDto,
    scope: DataScope,
    user: AuthenticatedUserContext,
  ) {
    await this.db.transaction(async (trx) => {
      const payout = await first<{
        id: string;
        provider_id: string;
        amount: string;
        bank_account_id: string | null;
        voided_at: Date | null;
      }>(
        trx
          .from(`${S}.dlv_payouts`)
          .select('*')
          .where({ id: payoutId })
          .forUpdate(),
      );

      if (!payout || payout.voided_at)
        throw new NotFoundException({
          code: 'DLV_PAYOUT_NOT_FOUND',
          message: 'Payout was not found.',
        });

      const used = await first<{ s: string | null }>(
        trx
          .from(`${S}.dlv_payout_allocations`)
          .sum({ s: 'amount' })
          .where({ payout_id: payoutId })
          .whereNull('voided_at'),
      );
      let free = d(payout.amount).minus(used?.s ?? 0);

      for (const a of dto.allocations) {
        const cycle = await first<CycleRow>(
          trx
            .from(`${S}.dlv_cycles`)
            .select('*')
            .where({ id: a.cycle_id })
            .forUpdate(),
        );

        if (!cycle)
          throw new NotFoundException({
            code: 'DLV_CYCLE_NOT_FOUND',
            message: 'Cycle was not found.',
          });

        assertBranchInScope(scope, cycle.branch_id);

        if (cycle.provider_id !== payout.provider_id)
          fail(
            'DLV_PAYOUT_PROVIDER_MISMATCH',
            'The cycle belongs to another platform.',
          );
        if (cycle.status === 'closed') {
          throw new ConflictException({
            code: 'DLV_CYCLE_LOCKED_PERIOD',
            message: 'The cycle is closed.',
            suggestion: 'allocate to a later cycle',
          });
        }
        if (cycle.status !== 'posted')
          fail('DLV_CYCLE_NOT_POSTED', 'Post the settlement entry first.');

        const amount = d(a.amount);
        const outstanding = d(cycle.net_receivable)
          .minus(cycle.allocated_total)
          .minus(cycle.residual_written_off);

        if (amount.gt(free))
          fail(
            'DLV_ALLOCATION_EXCEEDS_PAYOUT',
            'Allocations exceed the payout amount.',
            { free: m4(free) },
          );
        if (amount.gt(outstanding))
          fail(
            'DLV_ALLOCATION_EXCEEDS_CYCLE',
            'Allocation exceeds the cycle outstanding.',
            { outstanding: m4(outstanding) },
          );

        const [alloc] = await trx('dlv_payout_allocations')
          .withSchema(S)
          .insert({
            payout_id: payoutId,
            cycle_id: cycle.id,
            amount: m4(amount),
            created_by: user.claims.sub,
          })
          .returning<{ id: string }[]>('id');
        const accounts = await this.deliveryAccounts.requireForBranch(
          trx,
          cycle.provider_id,
          cycle.branch_id,
          user.claims.sub,
        );
        const bank = payout.bank_account_id
          ? (
              await first<{ gl_account_id: string }>(
                trx
                  .from(`${S}.bnk_bank_accounts`)
                  .select('gl_account_id')
                  .where({ id: payout.bank_account_id }),
              )
            )?.gl_account_id
          : await this.account(trx, 'cash_main', cycle.branch_id);
        const entry = await this.posting.postEntry(
          trx,
          {
            entry_date: await businessToday(trx),
            entry_type: 'receipt',
            description: `Platform receipt ${cycle.cycle_no}`,
            source_module: 'dlv_allocation',
            source_event_id: alloc.id,
            amounts_in: 'branch_currency',
            lines: [
              {
                account_id: bank as string,
                branch_id: cycle.branch_id,
                debit: m4(amount),
                description: 'Platform payout',
              },
              {
                account_id: accounts.receivable_account_id,
                branch_id: cycle.branch_id,
                credit: m4(amount),
                description: 'Platform payout',
              },
            ],
          },
          user.claims.sub,
        );

        await trx('dlv_payout_allocations')
          .withSchema(S)
          .where({ id: alloc.id })
          .update({ journal_entry_id: entry.id });
        free = free.minus(amount);
        await this.refreshCollection(trx, cycle.id);
      }
    });

    return this.getPayout(payoutId);
  }

  /* BR-DLV-24: an allocation is voided, never deleted */
  async voidAllocation(
    id: string,
    reason: string,
    scope: DataScope,
    user: AuthenticatedUserContext,
  ) {
    const alloc = await first<{
      id: string;
      cycle_id: string;
      journal_entry_id: string | null;
      voided_at: Date | null;
      payout_id: string | null;
    }>(this.db.from(`${S}.dlv_payout_allocations`).select('*').where({ id }));

    if (!alloc || alloc.voided_at)
      throw new NotFoundException({
        code: 'DLV_ALLOCATION_NOT_FOUND',
        message: 'Allocation was not found.',
      });

    const cycle = await this.load(alloc.cycle_id, scope);

    if (cycle.status === 'closed') {
      throw new ConflictException({
        code: 'DLV_CYCLE_LOCKED_PERIOD',
        message: 'The cycle is closed.',
      });
    }

    if (alloc.journal_entry_id)
      await this.journals.reverseEntry(
        alloc.journal_entry_id,
        { reason },
        user,
      );

    await this.db.transaction(async (trx) => {
      await trx('dlv_payout_allocations')
        .withSchema(S)
        .where({ id })
        .update({ voided_at: new Date(), voided_by: user.claims.sub });
      await this.refreshCollection(trx, cycle.id);
    });

    return this.get(cycle.id, scope);
  }

  private async refreshCollection(trx: Trx, cycleId: string): Promise<void> {
    const cycle = await first<CycleRow>(
      trx.from(`${S}.dlv_cycles`).select('*').where({ id: cycleId }),
    );

    if (!cycle) return;

    const sums = await many<{ alloc_type: string; s: string | null }>(
      trx
        .from(`${S}.dlv_payout_allocations`)
        .select('alloc_type')
        .sum({ s: 'amount' })
        .where({ cycle_id: cycleId })
        .whereNull('voided_at')
        .groupBy('alloc_type'),
    );
    const receipts = d(sums.find((x) => x.alloc_type === 'receipt')?.s ?? 0);
    const residual = d(sums.find((x) => x.alloc_type === 'residual')?.s ?? 0);
    const outstanding = d(cycle.net_receivable).minus(receipts).minus(residual);
    const status = outstanding.lte(0.0001)
      ? 'paid'
      : receipts.plus(residual).gt(0)
        ? 'partially_paid'
        : 'unpaid';

    await trx('dlv_cycles')
      .withSchema(S)
      .where({ id: cycleId })
      .update({
        allocated_total: m4(receipts),
        residual_written_off: m4(residual),
        collection_status: status,
      });
  }

  /* BR-DLV-21: a difference between the cycle net and what arrived must be named */
  async classifyResidual(
    id: string,
    dto: ClassifyResidualDto,
    scope: DataScope,
    user: AuthenticatedUserContext,
  ) {
    await this.db.transaction(async (trx) => {
      const cycle = await first<CycleRow>(
        trx.from(`${S}.dlv_cycles`).select('*').where({ id }).forUpdate(),
      );

      if (!cycle)
        throw new NotFoundException({
          code: 'DLV_CYCLE_NOT_FOUND',
          message: 'Cycle was not found.',
        });

      assertBranchInScope(scope, cycle.branch_id);

      if (cycle.status !== 'posted')
        fail('DLV_CYCLE_NOT_POSTED', 'The cycle must be posted and open.');

      const outstanding = d(cycle.net_receivable)
        .minus(cycle.allocated_total)
        .minus(cycle.residual_written_off);

      if (d(dto.amount).gt(outstanding)) {
        fail(
          'DLV_ALLOCATION_EXCEEDS_CYCLE',
          'The amount is more than the outstanding balance.',
          { outstanding: m4(outstanding) },
        );
      }

      const key: MappingKey =
        dto.classification === 'bank_transfer_fee'
          ? 'card_commission'
          : dto.classification === 'rounding'
            ? 'cash_short'
            : 'bad_debt_expense';
      const accounts = await this.deliveryAccounts.requireForBranch(
        trx,
        cycle.provider_id,
        cycle.branch_id,
        user.claims.sub,
      );
      const [alloc] = await trx('dlv_payout_allocations')
        .withSchema(S)
        .insert({
          payout_id: null,
          cycle_id: id,
          amount: m4(dto.amount),
          alloc_type: 'residual',
          classification: dto.classification,
          created_by: user.claims.sub,
        })
        .returning<{ id: string }[]>('id');
      const entry = await this.posting.postEntry(
        trx,
        {
          entry_date: await businessToday(trx),
          entry_type: 'manual',
          description: `Residual ${dto.classification} ${cycle.cycle_no}: ${dto.note}`,
          source_module: 'dlv_residual',
          source_event_id: alloc.id,
          amounts_in: 'branch_currency',
          lines: [
            {
              account_id: await this.account(trx, key, cycle.branch_id),
              branch_id: cycle.branch_id,
              debit: m4(dto.amount),
              description: dto.classification,
            },
            {
              account_id: accounts.receivable_account_id,
              branch_id: cycle.branch_id,
              credit: m4(dto.amount),
              description: dto.classification,
            },
          ],
        },
        user.claims.sub,
      );

      await trx('dlv_payout_allocations')
        .withSchema(S)
        .where({ id: alloc.id })
        .update({ journal_entry_id: entry.id });
      await this.refreshCollection(trx, id);
    });

    return this.get(id, scope);
  }

  /* ------------------------------ checklist + close ----------------------------- */

  async checklist(id: string, scope: DataScope) {
    const cycle = await this.load(id, scope);
    const lines = await this.lines(id);
    const unmatched = lines.filter((l) =>
      ['pending', 'diff'].includes(l.match_status),
    ).length;
    const disputes = await first<{ n: string }>(
      this.db
        .from(`${S}.dlv_disputes as x`)
        .join(`${S}.dlv_recon_items as i`, 'i.id', 'x.recon_item_id')
        .join(`${S}.dlv_statements as s`, 's.id', 'i.statement_id')
        .count('x.id as n')
        .where('s.cycle_id', id)
        .whereIn('x.status', [
          'open',
          'pending_approval',
          'submitted',
          'approved',
        ]),
    );
    const rejected = await first<{ n: string }>(
      this.db
        .from(`${S}.dlv_tax_invoices as t`)
        .join(`${S}.dlv_platform_orders as o`, 'o.id', 't.platform_order_id')
        .count('t.id as n')
        .where({
          't.status': 'rejected',
          'o.provider_id': cycle.provider_id,
          'o.branch_id': cycle.branch_id,
        })
        .whereBetween('o.business_date', [cycle.period_from, cycle.period_to]),
    );
    const settings = await loadSettings(this.db);
    const outstanding = d(cycle.net_receivable)
      .minus(cycle.allocated_total)
      .minus(cycle.residual_written_off);
    const items = [
      {
        code: 'DLV_CYCLE_HAS_UNMATCHED',
        label: 'Zero unmatched statement lines',
        passed: unmatched === 0,
        detail: { unmatched },
      },
      {
        code: 'DLV_CYCLE_HAS_OPEN_DISPUTES',
        label: 'Zero open disputes',
        passed: Number(disputes?.n ?? 0) === 0,
        detail: { open_disputes: Number(disputes?.n ?? 0) },
      },
      {
        code: 'DLV_CYCLE_NOT_POSTED',
        label: 'Settlement entry posted',
        passed: ['posted', 'closed'].includes(cycle.status),
        detail: { journal_entry_id: cycle.journal_entry_id },
      },
      {
        code: 'DLV_CYCLE_HAS_OUTSTANDING',
        label: 'Balance collected or classified',
        passed: outstanding.abs().lte(settings.rounding_tolerance),
        detail: { outstanding: m4(outstanding) },
      },
      {
        code: 'DLV_CYCLE_HAS_REJECTED_INVOICES',
        label: 'Zero rejected tax invoices',
        passed: Number(rejected?.n ?? 0) === 0,
        detail: { rejected: Number(rejected?.n ?? 0) },
      },
    ];

    return {
      cycle_id: id,
      status: cycle.status,
      items,
      can_close: items.every((i) => i.passed),
    };
  }

  async close(id: string, scope: DataScope, user: AuthenticatedUserContext) {
    const cycle = await this.load(id, scope);

    if (cycle.status === 'closed') return this.get(id, scope);

    const check = await this.checklist(id, scope);
    const failed = check.items.find((i) => !i.passed);

    if (failed) {
      fail(failed.code, `Cannot close the cycle: ${failed.label}.`, {
        checklist: check.items,
      });
    }

    await this.db('dlv_cycles')
      .withSchema(S)
      .where({ id })
      .update({
        status: 'closed',
        closed_at: new Date(),
        closed_by: user.claims.sub,
        checklist: JSON.stringify(check.items),
      });

    return this.get(id, scope);
  }

  /* ------------------------------ aging ----------------------------- */

  async aging(query: AgingQueryDto, scope: DataScope) {
    const asOf = query.as_of ?? (await businessToday(this.db));
    const base = this.db
      .from(`${S}.dlv_cycles as c`)
      .join(`${S}.dlv_providers as p`, 'p.id', 'c.provider_id');

    applyScope(base, scope, 'c.branch_id');
    if (query.provider_id) void base.where('c.provider_id', query.provider_id);
    if (query.branch_id) void base.where('c.branch_id', query.branch_id);

    const rows = await many<CycleRow & { provider_name: string }>(
      base.where('c.status', 'posted').select('c.*', 'p.name as provider_name'),
    );
    const buckets = ['not_due', '1_30', '31_60', '61_90', 'over_90'];
    const byCurrency: Record<string, Record<string, string>> = {};
    const detail = rows
      .map((c) => {
        const outstanding = d(c.net_receivable)
          .minus(c.allocated_total)
          .minus(c.residual_written_off);
        const overdue = c.due_date
          ? Math.floor(
              (new Date(`${asOf}T00:00:00Z`).getTime() -
                new Date(`${c.due_date}T00:00:00Z`).getTime()) /
                86400000,
            )
          : 0;
        const bucket =
          overdue <= 0
            ? 'not_due'
            : overdue <= 30
              ? '1_30'
              : overdue <= 60
                ? '31_60'
                : overdue <= 90
                  ? '61_90'
                  : 'over_90';

        return { c, outstanding, overdue, bucket };
      })
      .filter((x) => x.outstanding.gt(0.0001));

    for (const x of detail) {
      const cur = (byCurrency[x.c.currency_code] ??= Object.fromEntries(
        buckets.map((b) => [b, '0.0000']),
      ));

      cur[x.bucket] = m4(d(cur[x.bucket]).plus(x.outstanding));
    }

    return {
      as_of: asOf,
      totals_by_currency: byCurrency,
      items: detail.map((x) => ({
        cycle_id: x.c.id,
        cycle_no: x.c.cycle_no,
        provider_id: x.c.provider_id,
        provider_name: x.c.provider_name,
        branch_id: x.c.branch_id,
        currency_code: x.c.currency_code,
        due_date: x.c.due_date,
        days_overdue: Math.max(0, x.overdue),
        bucket: x.bucket,
        net_receivable: x.c.net_receivable,
        outstanding_amount: m4(x.outstanding),
        collection_status: x.c.collection_status,
      })),
    };
  }
}
