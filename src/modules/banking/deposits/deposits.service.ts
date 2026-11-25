import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { JournalEntriesService } from '../../accounting/journal-entries/journal-entries.service';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import type { PostingLineInput } from '../../accounting/journal-entries/journal-entries.types';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import type {
  BankAccountRow,
  CashDepositRow,
  CashDepositView,
  DepositSourceRow,
  Paginated,
} from '../banking.types';
import {
  APP,
  BankingSupportService,
  assertDate,
  isUniqueViolation,
  positive,
} from '../common/bnk-support.service';
import type {
  CreateCashDepositDto,
  ListDepositsQueryDto,
} from '../dto/banking.dto';

const VIEW = 'bnk.deposit.view';
const CREATE = 'bnk.deposit.create';
const APPROVE = 'bnk.deposit.approve';
const VOID = 'bnk.deposit.void';
const VOID_APPROVE = 'bnk.deposit.void_approve';

interface SessionLock {
  id: string;
  branch_id: string;
  status: string;
  currency_code: string;
  counted_total: string | null;
}

/*
 * FR-BNK-003 - cash deposits from POS cash sessions / the treasury to a
 * bank account. Draft -> posted (finance approval, one journal entry) ->
 * voided (request + second approval, reversing entry; nothing is deleted).
 */
@Injectable()
export class DepositsService {
  constructor(
    private readonly support: BankingSupportService,
    private readonly posting: PostingService,
    private readonly mappings: MappingsService,
    private readonly journalEntries: JournalEntriesService,
  ) {}

  /* ------------------------------ create ---------------------------- */

  async create(
    dto: CreateCashDepositDto,
    idempotencyKey: string,
    user: AuthenticatedUserContext,
  ): Promise<CashDepositView> {
    assertDate(dto.deposit_date, 'deposit_date');

    let id = '';

    try {
      id = await this.support
        .db()
        .transaction((trx) =>
          this.createWithin(trx, dto, idempotencyKey, user),
        );
    } catch (error) {
      if (isUniqueViolation(error)) {
        const again = await this.findByKey(this.support.db(), idempotencyKey);

        if (again) return this.view(again);

        throw new ConflictException({
          code: 'BNK_RECEIPT_DUPLICATE',
          message: 'This receipt number was already used for the bank account.',
        });
      }

      throw error;
    }

    return this.reload(id);
  }

  private async createWithin(
    trx: Knex.Transaction,
    dto: CreateCashDepositDto,
    key: string,
    user: AuthenticatedUserContext,
  ): Promise<string> {
    const bank = await this.support.findBank(trx, dto.bank_account_id, {
      forUpdate: true,
    });

    await this.support.assertWrite(user, CREATE, bank.branch_id);

    const existing = await this.findByKey(trx, key);

    if (existing) {
      if (
        existing.bank_account_id !== bank.id ||
        existing.receipt_no !== dto.receipt_no.trim()
      ) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'This Idempotency-Key was used for a different operation.',
        });
      }

      return existing.id;
    }

    this.support.assertBankActive(bank);
    this.support.assertNotReconciled(bank, dto.deposit_date);
    await this.support.assertPeriodOpen(trx, dto.deposit_date, [
      bank.branch_id,
    ]);

    const duplicate = await trx('bnk_cash_deposits')
      .withSchema(APP)
      .where({ bank_account_id: bank.id, receipt_no: dto.receipt_no.trim() })
      .whereNot({ status: 'voided' })
      .select<{ id: string }[]>('id')
      .first();

    if (duplicate) {
      throw new ConflictException({
        code: 'BNK_RECEIPT_DUPLICATE',
        message: 'This receipt number was already used for the bank account.',
        deposit_id: duplicate.id,
      });
    }

    const prepared =
      dto.source_type === 'cash_session'
        ? await this.prepareSessions(trx, dto, bank)
        : await this.prepareTreasury(trx, dto, bank, null);
    const depositId = (
      await trx.raw<{ rows: { id: string }[] }>(
        'SELECT gen_random_uuid() AS id',
      )
    ).rows[0].id;

    await trx('bnk_cash_deposits')
      .withSchema(APP)
      .insert({
        id: depositId,
        deposit_number: await this.support.nextNumber(
          trx,
          'bnk_deposit_number_seq',
          'DEP',
        ),
        bank_account_id: bank.id,
        deposit_date: dto.deposit_date,
        source_type: dto.source_type,
        source_account_id: prepared.sourceAccountId,
        amount: prepared.total.toFixed(4),
        receipt_no: dto.receipt_no.trim(),
        notes: dto.notes?.trim() || null,
        status: 'draft',
        idempotency_key: key,
        created_by: user.claims.sub,
      });

    if (prepared.sessions.length > 0) {
      await trx('bnk_deposit_sources')
        .withSchema(APP)
        .insert(
          prepared.sessions.map((session) => ({
            deposit_id: depositId,
            cash_session_id: session.id,
            amount: session.amount.toFixed(4),
          })),
        );
    }

    await this.support.event(
      trx,
      'bnk_cash_deposit',
      depositId,
      'deposit.created',
      user.claims.sub,
      {
        amount: prepared.total.toFixed(4),
        source_type: dto.source_type,
      },
    );

    return depositId;
  }

  /* BR-BNK-03: not above the cash left in each selected session */
  private async prepareSessions(
    trx: Knex.Transaction,
    dto: CreateCashDepositDto,
    bank: BankAccountRow,
  ): Promise<{
    total: Decimal;
    sourceAccountId: string | null;
    sessions: { id: string; amount: Decimal }[];
  }> {
    if (!dto.sessions || dto.sessions.length === 0) {
      throw new UnprocessableEntityException({
        code: 'BNK_SESSIONS_REQUIRED',
        message:
          'A cash-session deposit needs at least one closed cash session.',
      });
    }

    const ids = dto.sessions.map((session) => session.cash_session_id);

    if (new Set(ids).size !== ids.length) {
      throw new UnprocessableEntityException({
        code: 'BNK_DUPLICATE_SESSION',
        message: 'A cash session appears twice in the deposit.',
      });
    }

    let total = new Decimal(0);
    const sessions: { id: string; amount: Decimal }[] = [];

    for (const item of [...dto.sessions].sort((a, b) =>
      a.cash_session_id.localeCompare(b.cash_session_id),
    )) {
      const amount = positive(item.amount, 'BNK_DEPOSIT_AMOUNT_INVALID');
      const session = await this.lockSession(trx, item.cash_session_id);

      if (session.status !== 'closed' && session.status !== 'reconciled') {
        throw new UnprocessableEntityException({
          code: 'BNK_SESSION_NOT_CLOSED',
          message:
            'Only closed cash sessions (variance settled) can be deposited.',
          cash_session_id: session.id,
          status: session.status,
        });
      }

      if (session.counted_total === null) {
        throw new UnprocessableEntityException({
          code: 'BNK_SESSION_NOT_COUNTED',
          message: 'The cash session has no confirmed count.',
          cash_session_id: session.id,
        });
      }

      if (
        session.currency_code.toUpperCase() !== bank.currency_code.toUpperCase()
      ) {
        throw new BadRequestException({
          code: 'BNK_CURRENCY_MISMATCH',
          message:
            'The cash session currency differs from the bank account currency.',
          cash_session_id: session.id,
        });
      }

      const used = await this.sessionDeposited(trx, session.id);
      const available = new Decimal(session.counted_total).minus(used);

      if (amount.gt(available)) {
        throw new UnprocessableEntityException({
          code: 'BNK_DEPOSIT_EXCEEDS_SESSION',
          message: 'The amount is more than the cash left in the session.',
          cash_session_id: session.id,
          available: available.toFixed(4),
        });
      }

      total = total.plus(amount);
      sessions.push({ id: session.id, amount });
    }

    return { total, sourceAccountId: null, sessions };
  }

  /* treasury: the GL balance of the cash box less drafts already waiting */
  private async prepareTreasury(
    trx: Knex.Transaction,
    dto: CreateCashDepositDto,
    bank: BankAccountRow,
    excludeDepositId: string | null,
  ): Promise<{
    total: Decimal;
    sourceAccountId: string | null;
    sessions: { id: string; amount: Decimal }[];
  }> {
    if (!dto.source_account_id || !dto.amount) {
      throw new UnprocessableEntityException({
        code: 'BNK_TREASURY_SOURCE_REQUIRED',
        message: 'A treasury deposit needs source_account_id and amount.',
      });
    }

    const amount = positive(dto.amount, 'BNK_DEPOSIT_AMOUNT_INVALID');
    const source = await this.support.requireAccount(
      trx,
      dto.source_account_id,
      {
        types: ['asset'],
        bookId: bank.branch_id,
        label: 'The treasury account',
      },
    );

    if (source.id === bank.gl_account_id) {
      throw new UnprocessableEntityException({
        code: 'BNK_SAME_ACCOUNT',
        message: 'The source cannot be the bank account itself.',
      });
    }

    const balance = await this.support.glBalance(trx, source.id);
    const drafts = await this.treasuryDrafts(trx, source.id, excludeDepositId);
    const available = balance.minus(drafts);

    if (amount.gt(available)) {
      throw new UnprocessableEntityException({
        code: 'BNK_DEPOSIT_EXCEEDS_TREASURY',
        message: 'The amount is more than the treasury balance.',
        available: available.toFixed(4),
      });
    }

    return { total: amount, sourceAccountId: source.id, sessions: [] };
  }

  /* ------------------------------ approve --------------------------- */

  async approve(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<CashDepositView> {
    await this.support.db().transaction(async (trx) => {
      const deposit = await this.lock(trx, id);
      const bank = await this.support.findBank(trx, deposit.bank_account_id, {
        forUpdate: true,
      });

      await this.support.assertWrite(user, APPROVE, bank.branch_id);

      if (deposit.status === 'posted') return;

      if (deposit.status !== 'draft') {
        throw new ConflictException({
          code: 'BNK_DEPOSIT_NOT_DRAFT',
          message: `The deposit is ${deposit.status}.`,
        });
      }

      this.support.assertBankActive(bank);
      this.support.assertNotReconciled(bank, deposit.deposit_date);
      await this.support.assertPeriodOpen(trx, deposit.deposit_date, [
        bank.branch_id,
      ]);

      const lines: PostingLineInput[] = [
        {
          account_id: bank.gl_account_id,
          branch_id: bank.branch_id,
          debit: new Decimal(deposit.amount).toFixed(4),
          description: `Deposit ${deposit.deposit_number} (${deposit.receipt_no})`,
        },
      ];

      if (deposit.source_type === 'treasury') {
        const balance = await this.support.glBalance(
          trx,
          deposit.source_account_id as string,
        );
        const others = await this.treasuryDrafts(
          trx,
          deposit.source_account_id as string,
          deposit.id,
        );

        if (new Decimal(deposit.amount).gt(balance.minus(others))) {
          throw new UnprocessableEntityException({
            code: 'BNK_DEPOSIT_EXCEEDS_TREASURY',
            message: 'The treasury balance is now lower than the deposit.',
            available: balance.minus(others).toFixed(4),
          });
        }

        lines.push({
          account_id: deposit.source_account_id as string,
          branch_id: bank.branch_id,
          credit: new Decimal(deposit.amount).toFixed(4),
          description: `Deposit ${deposit.deposit_number}`,
        });
      } else {
        const sources = await trx('bnk_deposit_sources as d')
          .withSchema(APP)
          .join('ses_cash_sessions as s', 's.id', 'd.cash_session_id')
          .where('d.deposit_id', deposit.id)
          .select<{ branch_id: string; amount: string }[]>(
            's.branch_id',
            'd.amount',
          );
        const perBranch = new Map<string, Decimal>();

        for (const source of sources) {
          perBranch.set(
            source.branch_id,
            (perBranch.get(source.branch_id) ?? new Decimal(0)).plus(
              source.amount,
            ),
          );
        }

        for (const [branchId, amount] of [...perBranch].sort((a, b) =>
          a[0].localeCompare(b[0]),
        )) {
          lines.push({
            account_id: await this.mappings.resolveAccountId(
              'cash_drawer',
              branchId,
              trx,
            ),
            branch_id: branchId,
            credit: amount.toFixed(4),
            description: `Deposit ${deposit.deposit_number}`,
          });
        }
      }

      const entry = await this.posting.postEntry(
        trx,
        {
          entry_date: deposit.deposit_date,
          entry_type: 'receipt',
          description: `Cash deposit ${deposit.deposit_number} receipt ${deposit.receipt_no}`,
          source_module: 'bnk',
          source_event_id: `deposit:${deposit.id}`,
          amounts_in: 'branch_currency',
          lines,
        },
        user.claims.sub,
      );

      await trx('bnk_cash_deposits').withSchema(APP).where({ id }).update({
        status: 'posted',
        journal_entry_id: entry.id,
        approved_by: user.claims.sub,
        approved_at: trx.fn.now(),
      });
      await this.support.event(
        trx,
        'bnk_cash_deposit',
        id,
        'deposit.approved',
        user.claims.sub,
        {
          journal_entry_id: entry.id,
        },
      );
    });

    return this.reload(id);
  }

  /* --------------------------- void (2 steps) ----------------------- */

  /*
   * A draft is cancelled at once (no entry). A posted deposit gets a
   * void REQUEST that another user with bnk.deposit.void_approve must
   * approve (BR-BNK-05, whatever the amount).
   */
  async requestVoid(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
  ): Promise<CashDepositView> {
    await this.support.db().transaction(async (trx) => {
      const deposit = await this.lock(trx, id);
      const bank = await this.support.findBank(trx, deposit.bank_account_id);

      await this.support.assertWrite(user, VOID, bank.branch_id);

      if (deposit.status === 'voided') return;

      if (deposit.status === 'draft') {
        await trx('bnk_cash_deposits').withSchema(APP).where({ id }).update({
          status: 'voided',
          void_reason: reason,
          voided_by: user.claims.sub,
          voided_at: trx.fn.now(),
        });
        await this.support.event(
          trx,
          'bnk_cash_deposit',
          id,
          'deposit.draft_cancelled',
          user.claims.sub,
          { reason },
        );

        return;
      }

      await trx('bnk_cash_deposits').withSchema(APP).where({ id }).update({
        void_requested_by: user.claims.sub,
        void_requested_at: trx.fn.now(),
        void_reason: reason,
      });
      await this.support.event(
        trx,
        'bnk_cash_deposit',
        id,
        'deposit.void_requested',
        user.claims.sub,
        { reason },
      );
    });

    return this.reload(id);
  }

  async rejectVoid(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<CashDepositView> {
    await this.support.db().transaction(async (trx) => {
      const deposit = await this.lock(trx, id);
      const bank = await this.support.findBank(trx, deposit.bank_account_id);

      await this.support.assertWrite(user, VOID_APPROVE, bank.branch_id);

      if (deposit.status !== 'posted' || !deposit.void_requested_by) {
        throw new ConflictException({
          code: 'BNK_VOID_NOT_REQUESTED',
          message: 'There is no pending void request for this deposit.',
        });
      }

      await trx('bnk_cash_deposits').withSchema(APP).where({ id }).update({
        void_requested_by: null,
        void_requested_at: null,
        void_reason: null,
      });
      await this.support.event(
        trx,
        'bnk_cash_deposit',
        id,
        'deposit.void_rejected',
        user.claims.sub,
      );
    });

    return this.reload(id);
  }

  async approveVoid(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<CashDepositView> {
    const db = this.support.db();
    const deposit = await this.require(db, id);
    const bank = await this.support.findBank(db, deposit.bank_account_id);

    await this.support.assertWrite(user, VOID_APPROVE, bank.branch_id);

    if (deposit.status === 'voided') return this.view(deposit);

    if (
      deposit.status !== 'posted' ||
      !deposit.void_requested_by ||
      !deposit.journal_entry_id
    ) {
      throw new ConflictException({
        code: 'BNK_VOID_NOT_REQUESTED',
        message: 'Request the void first (a different user approves it).',
      });
    }

    if (deposit.void_requested_by === user.claims.sub) {
      throw new ForbiddenException({
        code: 'BNK_VOID_SELF_APPROVAL',
        message: 'The user who requested the void cannot approve it.',
      });
    }

    this.support.assertNotReconciled(bank, deposit.deposit_date);

    const matched = await db('bnk_reconciliation_matches as m')
      .withSchema(APP)
      .join('acc_journal_lines as l', 'l.id', 'm.journal_line_id')
      .where('l.entry_id', deposit.journal_entry_id)
      .whereNot('m.status', 'cancelled')
      .select<{ id: string }[]>('m.id')
      .first();

    if (matched) {
      throw new ConflictException({
        code: 'BNK_DEPOSIT_MATCHED',
        message:
          'The deposit is matched to a bank statement line. Unmatch it first.',
      });
    }

    const entry = await db('acc_journal_entries')
      .withSchema(APP)
      .where({ id: deposit.journal_entry_id })
      .select<{ status: string; reversed_by_entry_id: string | null }[]>(
        'status',
        'reversed_by_entry_id',
      )
      .first();
    let reversalId = entry?.reversed_by_entry_id ?? null;

    /* the reversal runs in its own transaction; a retry skips it */
    if (entry && entry.status !== 'reversed') {
      const reversal = await this.journalEntries.reverseEntry(
        deposit.journal_entry_id,
        {
          reason:
            `Void of deposit ${deposit.deposit_number}: ${deposit.void_reason ?? ''}`.slice(
              0,
              400,
            ),
        },
        user,
      );

      reversalId = reversal.id;
    }

    await db('bnk_cash_deposits').withSchema(APP).where({ id }).update({
      status: 'voided',
      void_entry_id: reversalId,
      voided_by: user.claims.sub,
      voided_at: db.fn.now(),
    });
    await this.support.event(
      db,
      'bnk_cash_deposit',
      id,
      'deposit.voided',
      user.claims.sub,
      {
        void_entry_id: reversalId,
      },
    );

    return this.reload(id);
  }

  /* ------------------------------- reads ---------------------------- */

  async get(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<CashDepositView> {
    const deposit = await this.require(this.support.db(), id);
    const bank = await this.support.findBank(
      this.support.db(),
      deposit.bank_account_id,
    );

    await this.support.assertRead(user, VIEW, bank.branch_id);

    return this.view(deposit);
  }

  async list(
    query: ListDepositsQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<Paginated<CashDepositView>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const readable = await this.support.readableBooks(user, VIEW);
    const base = this.support
      .db()('bnk_cash_deposits as d')
      .withSchema(APP)
      .join('bnk_bank_accounts as b', 'b.id', 'd.bank_account_id')
      .whereIn('b.branch_id', readable);

    if (query.bank_account_id)
      base.andWhere('d.bank_account_id', query.bank_account_id);
    if (query.status) base.andWhere('d.status', query.status);
    if (query.from) base.andWhere('d.deposit_date', '>=', query.from);
    if (query.to) base.andWhere('d.deposit_date', '<=', query.to);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('d.id as count');
    const rows = await base
      .clone()
      .select<CashDepositRow[]>('d.*')
      .orderBy('d.deposit_date', 'desc')
      .orderBy('d.deposit_number', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return {
      items: await Promise.all(rows.map((row) => this.view(row))),
      total: Number(count),
      page,
      limit,
    };
  }

  /* ----------------------------- helpers ---------------------------- */

  private async reload(id: string): Promise<CashDepositView> {
    return this.view(await this.require(this.support.db(), id));
  }

  private async view(deposit: CashDepositRow): Promise<CashDepositView> {
    const sources = await this.support
      .db()('bnk_deposit_sources')
      .withSchema(APP)
      .where({ deposit_id: deposit.id })
      .select<DepositSourceRow[]>('*');

    return { ...deposit, sources };
  }

  private async require(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<CashDepositRow> {
    const row = await db('bnk_cash_deposits')
      .withSchema(APP)
      .where({ id })
      .select<CashDepositRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'BNK_DEPOSIT_NOT_FOUND',
        message: 'Cash deposit was not found.',
      });
    }

    return row;
  }

  private async lock(
    trx: Knex.Transaction,
    id: string,
  ): Promise<CashDepositRow> {
    const row = await trx('bnk_cash_deposits')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<CashDepositRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'BNK_DEPOSIT_NOT_FOUND',
        message: 'Cash deposit was not found.',
      });
    }

    return row;
  }

  private findByKey(
    db: Knex | Knex.Transaction,
    key: string,
  ): Promise<CashDepositRow | undefined> {
    return db('bnk_cash_deposits')
      .withSchema(APP)
      .where({ idempotency_key: key })
      .select<CashDepositRow[]>('*')
      .first();
  }

  private async lockSession(
    trx: Knex.Transaction,
    id: string,
  ): Promise<SessionLock> {
    const result = await trx.raw<{ rows: SessionLock[] }>(
      `SELECT s.id, s.branch_id, s.status, s.currency_code,
              (SELECT c.counted_total::text FROM ${APP}.ses_blind_counts c
                WHERE c.cash_session_id = s.id) AS counted_total
         FROM ${APP}.ses_cash_sessions s
        WHERE s.id = ?
        FOR UPDATE OF s`,
      [id],
    );

    if (!result.rows[0]) {
      throw new NotFoundException({
        code: 'BNK_SESSION_NOT_FOUND',
        message: 'Cash session was not found.',
        cash_session_id: id,
      });
    }

    return result.rows[0];
  }

  /* drafts and posted deposits both consume the session cash */
  private async sessionDeposited(
    trx: Knex.Transaction,
    sessionId: string,
  ): Promise<Decimal> {
    const row = await trx('bnk_deposit_sources as d')
      .withSchema(APP)
      .join('bnk_cash_deposits as c', 'c.id', 'd.deposit_id')
      .where('d.cash_session_id', sessionId)
      .whereNot('c.status', 'voided')
      .sum<{ total: string | null }[]>({ total: 'd.amount' });

    return new Decimal(row[0]?.total ?? 0);
  }

  private async treasuryDrafts(
    trx: Knex.Transaction,
    accountId: string,
    excludeDepositId: string | null,
  ): Promise<Decimal> {
    const query = trx('bnk_cash_deposits')
      .withSchema(APP)
      .where({ source_account_id: accountId, status: 'draft' });

    if (excludeDepositId) query.whereNot({ id: excludeDepositId });

    const row = await query.sum<{ total: string | null }[]>({
      total: 'amount',
    });

    return new Decimal(row[0]?.total ?? 0);
  }
}
