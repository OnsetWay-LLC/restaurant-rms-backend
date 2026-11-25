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
import { FxRatesService } from '../../accounting/fx/fx-rates.service';
import { JournalEntriesService } from '../../accounting/journal-entries/journal-entries.service';
import type { PostingLineInput } from '../../accounting/journal-entries/journal-entries.types';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import type { BankAccountRow, Paginated } from '../banking.types';
import {
  APP,
  BankingSupportService,
  assertDate,
  isUniqueViolation,
  positive,
} from '../common/bnk-support.service';
import type {
  CreateTransferDto,
  ListTransfersQueryDto,
} from '../dto/n8-banking.dto';

const VIEW = 'bnk.transfer.view';
const CREATE = 'bnk.transfer.create';
const APPROVE = 'bnk.transfer.approve';

export interface TransferRow {
  id: string;
  transfer_number: string;
  status: 'draft' | 'posted' | 'voided';
  transfer_date: string;
  from_bank_account_id: string | null;
  from_gl_account_id: string;
  from_branch_id: string;
  from_currency: string;
  to_bank_account_id: string | null;
  to_gl_account_id: string;
  to_branch_id: string;
  to_currency: string;
  amount: string;
  exchange_rate: string;
  to_amount: string;
  reference: string | null;
  notes: string | null;
  journal_entry_id: string | null;
  void_entry_id: string | null;
  void_reason: string | null;
  void_requested_by: string | null;
  void_requested_at: Date | null;
  idempotency_key: string;
  created_by: string | null;
  created_at: Date;
  approved_by: string | null;
  approved_at: Date | null;
  voided_by: string | null;
  voided_at: Date | null;
  /* Z2_FIN: realized exchange difference of a cross-currency transfer (restaurant currency) */
  fx_base_currency: string | null;
  fx_from_rate: string | null;
  fx_to_rate: string | null;
  fx_base_from: string | null;
  fx_base_to: string | null;
  /* + gain / - loss */
  fx_gain_loss: string;
  fx_is_stale: boolean;
}

/* the exchange difference a cross-currency transfer would book (no posting) */
export interface TransferFxPreview {
  cross_currency: boolean;
  from_currency: string;
  to_currency: string;
  base_currency: string;
  amount: string;
  exchange_rate: string;
  to_amount: string;
  /* null = no ledger rate is available for that currency on the date */
  from_ledger_rate: string | null;
  to_ledger_rate: string | null;
  base_from: string | null;
  base_to: string | null;
  fx_gain_loss: string | null;
  kind: 'none' | 'gain' | 'loss' | 'unknown';
  is_stale: boolean;
  message: string | null;
}

interface FxPlan {
  base: string;
  fromRate: string;
  toRate: string;
  baseFrom: Decimal;
  baseTo: Decimal;
  difference: Decimal;
  stale: boolean;
  fromSnapshot: { id: string; rate: string; is_stale: boolean } | null;
  toSnapshot: { id: string; rate: string; is_stale: boolean } | null;
}

interface Side {
  glAccountId: string;
  branchId: string;
  currency: string;
  bank: BankAccountRow | null;
}

/*
 * FR-BNK-004 - transfers between bank accounts and treasury (cash) GL
 * accounts. draft -> posted (one balanced journal entry: Dr target /
 * Cr source) -> voided (BR-BNK-05: a posted transfer is voided by a
 * request plus the approval of a different user). Cash sessions as a
 * source / target are not supported (use cash deposits for those).
 */
@Injectable()
export class TransfersService {
  constructor(
    private readonly support: BankingSupportService,
    private readonly posting: PostingService,
    private readonly journalEntries: JournalEntriesService,
    private readonly fxRates: FxRatesService,
    private readonly mappings: MappingsService,
  ) {}

  /* ------------------------------ create ---------------------------- */

  async create(
    dto: CreateTransferDto,
    key: string,
    user: AuthenticatedUserContext,
  ): Promise<TransferRow> {
    assertDate(dto.transfer_date, 'transfer_date');

    const amount = positive(dto.amount, 'BNK_TRANSFER_AMOUNT_INVALID');
    const db = this.support.db();

    try {
      const id = await db.transaction(async (trx) => {
        const existing = await trx('bnk_account_transfers')
          .withSchema(APP)
          .where({ idempotency_key: key })
          .select<TransferRow[]>('*')
          .first();

        if (existing) {
          if (!new Decimal(existing.amount).eq(amount)) {
            throw new ConflictException({
              code: 'IDEMPOTENCY_KEY_REUSED',
              message:
                'This Idempotency-Key was used for a different operation.',
            });
          }

          return existing.id;
        }

        const from = await this.side(
          trx,
          dto.from_bank_account_id,
          dto.from_gl_account_id,
          user,
          CREATE,
        );
        const to = await this.side(
          trx,
          dto.to_bank_account_id,
          dto.to_gl_account_id,
          user,
          CREATE,
        );

        if (from.glAccountId === to.glAccountId) {
          throw new BadRequestException({
            code: 'BNK_TRANSFER_SAME_ACCOUNT',
            message: 'The source and the target cannot be the same account.',
          });
        }

        const { rate, toAmount } = this.convert(
          amount,
          from.currency,
          to.currency,
          dto.exchange_rate,
        );

        await this.assertBalance(trx, from.glAccountId, amount, null);
        await this.assertDay(trx, dto.transfer_date, from, to);

        const number = await this.support.nextNumber(
          trx,
          'bnk_transfer_number_seq',
          'TRF',
        );
        const inserted = await trx('bnk_account_transfers')
          .withSchema(APP)
          .insert({
            transfer_number: number,
            status: 'draft',
            transfer_date: dto.transfer_date,
            from_bank_account_id: from.bank?.id ?? null,
            from_gl_account_id: from.glAccountId,
            from_branch_id: from.branchId,
            from_currency: from.currency,
            to_bank_account_id: to.bank?.id ?? null,
            to_gl_account_id: to.glAccountId,
            to_branch_id: to.branchId,
            to_currency: to.currency,
            amount: amount.toFixed(4),
            exchange_rate: rate.toFixed(8),
            to_amount: toAmount.toFixed(4),
            reference: dto.reference ?? null,
            notes: dto.notes ?? null,
            idempotency_key: key,
            created_by: user.claims.sub,
          })
          .returning<{ id: string }[]>('id');

        await this.support.event(
          trx,
          'bnk_account_transfer',
          inserted[0].id,
          'transfer.created',
          user.claims.sub,
          {
            amount: amount.toFixed(4),
          },
        );

        return inserted[0].id;
      });

      return await this.require(db, id);
    } catch (error) {
      if (isUniqueViolation(error)) {
        const again = await db('bnk_account_transfers')
          .withSchema(APP)
          .where({ idempotency_key: key })
          .select<TransferRow[]>('*')
          .first();

        if (again) return again;
      }

      throw error;
    }
  }

  /* ------------------------------ approve --------------------------- */

  async approve(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<TransferRow> {
    const db = this.support.db();

    await db.transaction(async (trx) => {
      const transfer = await this.lock(trx, id);

      await this.assertWriteBoth(transfer, APPROVE, user);

      if (transfer.status === 'posted') return;

      if (transfer.status !== 'draft') {
        throw new ConflictException({
          code: 'BNK_TRANSFER_NOT_DRAFT',
          message: `The transfer is ${transfer.status}.`,
        });
      }

      const from = await this.side(
        trx,
        transfer.from_bank_account_id ?? undefined,
        transfer.from_bank_account_id ? undefined : transfer.from_gl_account_id,
        user,
        APPROVE,
      );
      const to = await this.side(
        trx,
        transfer.to_bank_account_id ?? undefined,
        transfer.to_bank_account_id ? undefined : transfer.to_gl_account_id,
        user,
        APPROVE,
      );
      const amount = new Decimal(transfer.amount);

      await this.assertBalance(
        trx,
        transfer.from_gl_account_id,
        amount,
        transfer.id,
      );
      await this.assertDay(
        trx,
        String(transfer.transfer_date).slice(0, 10),
        from,
        to,
      );

      const text = `Transfer ${transfer.transfer_number}`;
      const date = String(transfer.transfer_date).slice(0, 10);
      const plan =
        from.currency !== to.currency
          ? await this.fxPlan(
              trx,
              date,
              from.currency,
              to.currency,
              amount,
              new Decimal(transfer.to_amount),
            )
          : null;
      const lines: PostingLineInput[] = plan
        ? await this.crossCurrencyLines(trx, transfer, from, to, plan, text)
        : [
            {
              account_id: transfer.to_gl_account_id,
              branch_id: transfer.to_branch_id,
              debit: new Decimal(transfer.to_amount).toFixed(4),
              description: text,
            },
            {
              account_id: transfer.from_gl_account_id,
              branch_id: transfer.from_branch_id,
              credit: amount.toFixed(4),
              description: text,
            },
          ];
      const entry = await this.posting.postEntry(
        trx,
        {
          entry_date: date,
          entry_type: 'payment',
          description: text,
          source_module: 'bnk',
          source_event_id: `transfer:${transfer.id}`,
          amounts_in: 'branch_currency',
          /* a cross-currency entry arrives already converted to the restaurant currency */
          precomputed_fx: plan
            ? { has_fx: true, fx_is_stale: plan.stale }
            : undefined,
          lines,
        },
        user.claims.sub,
      );

      await trx('bnk_account_transfers')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'posted',
          journal_entry_id: entry.id,
          approved_by: user.claims.sub,
          approved_at: trx.fn.now(),
          ...(plan
            ? {
                fx_base_currency: plan.base,
                fx_from_rate: plan.fromRate,
                fx_to_rate: plan.toRate,
                fx_base_from: plan.baseFrom.toFixed(4),
                fx_base_to: plan.baseTo.toFixed(4),
                fx_gain_loss: plan.difference.toFixed(4),
                fx_is_stale: plan.stale,
              }
            : {}),
        });
      await this.support.event(
        trx,
        'bnk_account_transfer',
        id,
        'transfer.approved',
        user.claims.sub,
        {
          journal_entry_id: entry.id,
          fx_gain_loss: plan ? plan.difference.toFixed(4) : null,
        },
      );
    });

    return this.require(db, id);
  }

  /* --------------------------- void (2 steps) ----------------------- */

  async requestVoid(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
  ): Promise<TransferRow> {
    const db = this.support.db();

    await db.transaction(async (trx) => {
      const transfer = await this.lock(trx, id);

      await this.assertWriteBoth(transfer, CREATE, user);

      if (transfer.status === 'voided') return;

      if (transfer.status === 'draft') {
        await trx('bnk_account_transfers')
          .withSchema(APP)
          .where({ id })
          .update({
            status: 'voided',
            void_reason: reason,
            voided_by: user.claims.sub,
            voided_at: trx.fn.now(),
          });
        await this.support.event(
          trx,
          'bnk_account_transfer',
          id,
          'transfer.draft_cancelled',
          user.claims.sub,
          { reason },
        );

        return;
      }

      await trx('bnk_account_transfers').withSchema(APP).where({ id }).update({
        void_requested_by: user.claims.sub,
        void_requested_at: trx.fn.now(),
        void_reason: reason,
      });
      await this.support.event(
        trx,
        'bnk_account_transfer',
        id,
        'transfer.void_requested',
        user.claims.sub,
        { reason },
      );
    });

    return this.require(db, id);
  }

  async rejectVoid(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<TransferRow> {
    const db = this.support.db();

    await db.transaction(async (trx) => {
      const transfer = await this.lock(trx, id);

      await this.assertWriteBoth(transfer, APPROVE, user);

      if (transfer.status !== 'posted' || !transfer.void_requested_by) {
        throw new ConflictException({
          code: 'BNK_VOID_NOT_REQUESTED',
          message: 'There is no pending void request for this transfer.',
        });
      }

      await trx('bnk_account_transfers').withSchema(APP).where({ id }).update({
        void_requested_by: null,
        void_requested_at: null,
        void_reason: null,
      });
      await this.support.event(
        trx,
        'bnk_account_transfer',
        id,
        'transfer.void_rejected',
        user.claims.sub,
      );
    });

    return this.require(db, id);
  }

  async approveVoid(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<TransferRow> {
    const db = this.support.db();
    const transfer = await this.require(db, id);

    await this.assertWriteBoth(transfer, APPROVE, user);

    if (transfer.status === 'voided') return transfer;

    if (
      transfer.status !== 'posted' ||
      !transfer.void_requested_by ||
      !transfer.journal_entry_id
    ) {
      throw new ConflictException({
        code: 'BNK_VOID_NOT_REQUESTED',
        message: 'Request the void first (a different user approves it).',
      });
    }

    if (transfer.void_requested_by === user.claims.sub) {
      throw new ForbiddenException({
        code: 'BNK_VOID_SELF_APPROVAL',
        message: 'The user who requested the void cannot approve it.',
      });
    }

    const entry = await db('acc_journal_entries')
      .withSchema(APP)
      .where({ id: transfer.journal_entry_id })
      .select<{ status: string; reversed_by_entry_id: string | null }[]>(
        'status',
        'reversed_by_entry_id',
      )
      .first();
    let reversalId = entry?.reversed_by_entry_id ?? null;

    /* the reversal runs in its own transaction; a retry skips it */
    if (entry && entry.status !== 'reversed') {
      const reversal = await this.journalEntries.reverseEntry(
        transfer.journal_entry_id,
        {
          reason:
            `Void of transfer ${transfer.transfer_number}: ${transfer.void_reason ?? ''}`.slice(
              0,
              400,
            ),
        },
        user,
      );

      reversalId = reversal.id;
    }

    await db('bnk_account_transfers').withSchema(APP).where({ id }).update({
      status: 'voided',
      void_entry_id: reversalId,
      voided_by: user.claims.sub,
      voided_at: db.fn.now(),
    });
    await this.support.event(
      db,
      'bnk_account_transfer',
      id,
      'transfer.voided',
      user.claims.sub,
      {
        void_entry_id: reversalId,
      },
    );

    return this.require(db, id);
  }

  /* ------------------------------ FX preview ------------------------ */

  /*
   * What the approval would book as realized exchange difference: the
   * transfer is entered at the agreed exchange_rate, the ledger converts each
   * side at the rate table of the transfer date, the difference is a gain or
   * a loss on the fx_gain_loss account.
   */
  async previewFx(
    dto: CreateTransferDto,
    user: AuthenticatedUserContext,
  ): Promise<TransferFxPreview> {
    assertDate(dto.transfer_date, 'transfer_date');

    const amount = positive(dto.amount, 'BNK_TRANSFER_AMOUNT_INVALID');
    const db = this.support.db();
    const from = await this.side(
      db,
      dto.from_bank_account_id,
      dto.from_gl_account_id,
      user,
      VIEW,
    );
    const to = await this.side(
      db,
      dto.to_bank_account_id,
      dto.to_gl_account_id,
      user,
      VIEW,
    );
    const { rate, toAmount } = this.convert(
      amount,
      from.currency,
      to.currency,
      dto.exchange_rate,
    );
    const base = await this.baseCurrency(db);
    const result: TransferFxPreview = {
      cross_currency: from.currency !== to.currency,
      from_currency: from.currency,
      to_currency: to.currency,
      base_currency: base,
      amount: amount.toFixed(4),
      exchange_rate: rate.toFixed(8),
      to_amount: toAmount.toFixed(4),
      from_ledger_rate: null,
      to_ledger_rate: null,
      base_from: null,
      base_to: null,
      fx_gain_loss: null,
      kind: 'none',
      is_stale: false,
      message: null,
    };

    if (!result.cross_currency) {
      result.fx_gain_loss = '0.0000';

      return result;
    }

    const fromResolved =
      from.currency === base
        ? null
        : await this.fxRates.resolve(
            db,
            from.currency,
            base,
            dto.transfer_date,
          );
    const toResolved =
      to.currency === base
        ? null
        : await this.fxRates.resolve(db, to.currency, base, dto.transfer_date);

    if (
      (from.currency !== base && !fromResolved) ||
      (to.currency !== base && !toResolved)
    ) {
      result.kind = 'unknown';
      result.message = `There is no ledger exchange rate to ${base} on or before ${dto.transfer_date}; add it in the rate table before approving.`;

      return result;
    }

    const fromRate = fromResolved
      ? new Decimal(fromResolved.rate)
      : new Decimal(1);
    const toRate = toResolved ? new Decimal(toResolved.rate) : new Decimal(1);
    const baseFrom = amount
      .times(fromRate)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const baseTo = toAmount
      .times(toRate)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const difference = baseTo.minus(baseFrom);

    result.from_ledger_rate = fromRate.toFixed(8);
    result.to_ledger_rate = toRate.toFixed(8);
    result.base_from = baseFrom.toFixed(4);
    result.base_to = baseTo.toFixed(4);
    result.fx_gain_loss = difference.toFixed(4);
    result.kind = difference.isZero()
      ? 'none'
      : difference.gt(0)
        ? 'gain'
        : 'loss';
    result.is_stale =
      Boolean(fromResolved?.is_stale) || Boolean(toResolved?.is_stale);

    return result;
  }

  /* ------------------------------- reads ---------------------------- */

  async get(id: string, user: AuthenticatedUserContext): Promise<TransferRow> {
    const transfer = await this.require(this.support.db(), id);

    await this.support.assertRead(user, VIEW, transfer.from_branch_id);

    return transfer;
  }

  async list(
    query: ListTransfersQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<Paginated<TransferRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const readable = await this.support.readableBooks(user, VIEW);
    const base = this.support
      .db()('bnk_account_transfers as t')
      .withSchema(APP)
      .whereIn('t.from_branch_id', readable);

    if (query.bank_account_id) {
      base.andWhere((builder) => {
        void builder
          .where('t.from_bank_account_id', query.bank_account_id as string)
          .orWhere('t.to_bank_account_id', query.bank_account_id as string);
      });
    }

    if (query.status) base.andWhere('t.status', query.status);
    if (query.from) base.andWhere('t.transfer_date', '>=', query.from);
    if (query.to) base.andWhere('t.transfer_date', '<=', query.to);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('t.id as count');
    const rows = await base
      .clone()
      .select<TransferRow[]>('t.*')
      .orderBy('t.transfer_date', 'desc')
      .orderBy('t.transfer_number', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items: rows, total: Number(count), page, limit };
  }

  /* ----------------------------- helpers ---------------------------- */

  private async side(
    trx: Knex | Knex.Transaction,
    bankId: string | undefined,
    glId: string | undefined,
    user: AuthenticatedUserContext,
    code: string,
  ): Promise<Side> {
    if ((bankId && glId) || (!bankId && !glId)) {
      throw new BadRequestException({
        code: 'BNK_TRANSFER_SIDE_INVALID',
        message:
          'Give exactly one of the bank account or the treasury GL account for each side.',
      });
    }

    if (bankId) {
      const bank = await this.support.findBank(trx, bankId);

      await this.support.assertWrite(user, code, bank.branch_id);
      this.support.assertBankActive(bank);

      return {
        glAccountId: bank.gl_account_id,
        branchId: bank.branch_id,
        currency: bank.currency_code.toUpperCase(),
        bank,
      };
    }

    const account = await this.support.requireAccount(trx, glId as string, {
      types: ['asset'],
      label: 'The treasury account',
    });

    await this.support.assertWrite(user, code, account.book_branch_id);

    const branch = await trx('branches')
      .withSchema(APP)
      .where({ id: account.book_branch_id })
      .select<{ currency_code: string }[]>('currency_code')
      .first();

    return {
      glAccountId: account.id,
      branchId: account.book_branch_id,
      currency: (branch?.currency_code ?? 'JOD').toUpperCase(),
      bank: null,
    };
  }

  private convert(
    amount: Decimal,
    fromCurrency: string,
    toCurrency: string,
    rateText: string | undefined,
  ): { rate: Decimal; toAmount: Decimal } {
    if (fromCurrency === toCurrency)
      return { rate: new Decimal(1), toAmount: amount };

    if (!rateText) {
      throw new UnprocessableEntityException({
        code: 'BNK_EXCHANGE_RATE_REQUIRED',
        message: `The currencies differ (${fromCurrency} -> ${toCurrency}); send exchange_rate (target units per 1 source unit).`,
      });
    }

    const rate = new Decimal(rateText);

    if (!rate.gt(0)) {
      throw new UnprocessableEntityException({
        code: 'BNK_EXCHANGE_RATE_REQUIRED',
        message: 'exchange_rate must be greater than zero.',
      });
    }

    return {
      rate,
      toAmount: amount.times(rate).toDecimalPlaces(4, Decimal.ROUND_HALF_UP),
    };
  }

  private async baseCurrency(db: Knex | Knex.Transaction): Promise<string> {
    const row = await db('restaurant_profile')
      .withSchema(APP)
      .select<{ currency_code: string | null }[]>('currency_code')
      .first();

    return (row?.currency_code ?? 'JOD').toUpperCase();
  }

  /*
   * Z2_FIN: both amounts in the restaurant currency at the ledger rate of the
   * transfer date (a rate snapshot is stored per foreign currency). The
   * difference between what arrives and what leaves is the realized
   * exchange gain (+) or loss (-).
   */
  private async fxPlan(
    trx: Knex.Transaction,
    date: string,
    fromCurrency: string,
    toCurrency: string,
    amount: Decimal,
    toAmount: Decimal,
  ): Promise<FxPlan> {
    const base = await this.baseCurrency(trx);
    const fromSnapshot =
      fromCurrency === base
        ? null
        : await this.fxRates.snapshot(trx, fromCurrency, base, date);
    const toSnapshot =
      toCurrency === base
        ? null
        : await this.fxRates.snapshot(trx, toCurrency, base, date);
    const fromRate = fromSnapshot ? fromSnapshot.rate : '1.00000000';
    const toRate = toSnapshot ? toSnapshot.rate : '1.00000000';
    const baseFrom = amount
      .times(fromRate)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const baseTo = toAmount
      .times(toRate)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

    return {
      base,
      fromRate,
      toRate,
      baseFrom,
      baseTo,
      difference: baseTo.minus(baseFrom),
      stale: Boolean(fromSnapshot?.is_stale) || Boolean(toSnapshot?.is_stale),
      fromSnapshot,
      toSnapshot,
    };
  }

  private async crossCurrencyLines(
    trx: Knex.Transaction,
    transfer: TransferRow,
    from: Side,
    to: Side,
    plan: FxPlan,
    text: string,
  ): Promise<PostingLineInput[]> {
    const lines: PostingLineInput[] = [
      {
        account_id: transfer.to_gl_account_id,
        branch_id: transfer.to_branch_id,
        debit: plan.baseTo.toFixed(4),
        description: text,
        currency_code: plan.toSnapshot ? to.currency : null,
        original_debit: plan.toSnapshot
          ? new Decimal(transfer.to_amount).toFixed(4)
          : null,
        original_credit: plan.toSnapshot ? '0.0000' : null,
        fx_rate: plan.toSnapshot ? plan.toSnapshot.rate : null,
        fx_snapshot_id: plan.toSnapshot ? plan.toSnapshot.id : null,
      },
      {
        account_id: transfer.from_gl_account_id,
        branch_id: transfer.from_branch_id,
        credit: plan.baseFrom.toFixed(4),
        description: text,
        currency_code: plan.fromSnapshot ? from.currency : null,
        original_debit: plan.fromSnapshot ? '0.0000' : null,
        original_credit: plan.fromSnapshot
          ? new Decimal(transfer.amount).toFixed(4)
          : null,
        fx_rate: plan.fromSnapshot ? plan.fromSnapshot.rate : null,
        fx_snapshot_id: plan.fromSnapshot ? plan.fromSnapshot.id : null,
      },
    ];

    if (!plan.difference.isZero()) {
      const gainLoss = await this.mappings.resolveAccountId(
        'fx_gain_loss',
        transfer.to_branch_id,
        trx,
      );
      const gain = plan.difference.gt(0);
      const note = `${text} - exchange ${gain ? 'gain' : 'loss'}`;

      lines.push({
        account_id: gainLoss,
        branch_id: transfer.to_branch_id,
        ...(gain
          ? { credit: plan.difference.abs().toFixed(4) }
          : { debit: plan.difference.abs().toFixed(4) }),
        description: note,
      });
    }

    return lines;
  }

  /* source balance less the draft transfers already waiting on it */
  private async assertBalance(
    trx: Knex.Transaction,
    glAccountId: string,
    amount: Decimal,
    excludeId: string | null,
  ): Promise<void> {
    const balance = await this.support.glBalance(trx, glAccountId);
    const query = trx('bnk_account_transfers')
      .withSchema(APP)
      .where({ from_gl_account_id: glAccountId, status: 'draft' });

    if (excludeId) void query.whereNot({ id: excludeId });

    const drafts = await query.sum<{ total: string | null }[]>({
      total: 'amount',
    });
    const available = balance.minus(new Decimal(drafts[0]?.total ?? 0));

    if (amount.gt(available)) {
      throw new UnprocessableEntityException({
        code: 'BNK_TRANSFER_EXCEEDS_BALANCE',
        message: 'The amount is more than the balance of the source account.',
        available: available.toFixed(4),
      });
    }
  }

  private async assertDay(
    trx: Knex.Transaction,
    date: string,
    from: Side,
    to: Side,
  ): Promise<void> {
    if (from.bank) this.support.assertNotReconciled(from.bank, date);
    if (to.bank) this.support.assertNotReconciled(to.bank, date);

    await this.support.assertPeriodOpen(trx, date, [
      ...new Set([from.branchId, to.branchId]),
    ]);
  }

  private async assertWriteBoth(
    transfer: TransferRow,
    code: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    await this.support.assertWrite(user, code, transfer.from_branch_id);

    if (transfer.to_branch_id !== transfer.from_branch_id) {
      await this.support.assertWrite(user, code, transfer.to_branch_id);
    }
  }

  private async lock(trx: Knex.Transaction, id: string): Promise<TransferRow> {
    const row = await trx('bnk_account_transfers')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<TransferRow[]>('*')
      .first();

    if (!row) throw this.notFound();

    return row;
  }

  private async require(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<TransferRow> {
    const row = await db('bnk_account_transfers')
      .withSchema(APP)
      .where({ id })
      .select<TransferRow[]>('*')
      .first();

    if (!row) throw this.notFound();

    return row;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'BNK_TRANSFER_NOT_FOUND',
      message: 'Transfer was not found.',
    });
  }
}
