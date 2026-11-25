import { randomInt } from 'node:crypto';

import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import * as argon2 from 'argon2';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import type { MappingKey } from '../../accounting/accounting.constants';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import {
  addMonths,
  isValidLuhn,
  luhnCheckDigit,
  maskCard,
} from '../common/loyalty-math';
import {
  can,
  dbToday,
  newId,
  toCsv,
  writeAudit,
  writeEvent,
} from '../common/loyalty-util';
import type {
  ActivateGiftCardDto,
  BalanceInquiryDto,
  CashRefundDto,
  CreateGiftCardBatchDto,
  CreateGiftCardTypeDto,
  ExtendGiftCardDto,
  IssueGiftCardDto,
  ListGiftCardsQueryDto,
  ReloadGiftCardDto,
  UpdateGiftCardTypeDto,
} from '../dto/gift-card.dto';
import { LOYALTY_APP as APP } from '../loyalty.types';
import type { AmountPart } from '../loyalty.types';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';

export type CardStatus =
  | 'issued'
  | 'active'
  | 'partially_used'
  | 'depleted'
  | 'expired'
  | 'voided'
  | 'blocked';

export interface GiftCardTypeRow {
  id: string;
  name: string;
  face_value: string | null;
  min_amount: string;
  max_amount: string;
  validity_months: number;
  reloadable: boolean;
  pin_required: boolean;
  is_active: boolean;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface GiftCardRow {
  id: string;
  card_number: string;
  pin_hash: string | null;
  type_id: string;
  batch_id: string | null;
  status: CardStatus;
  blocked_prev_status: CardStatus | null;
  balance: string;
  initial_amount: string;
  currency_code: string;
  issue_branch_id: string | null;
  buyer_customer_id: string | null;
  recipient_customer_id: string | null;
  replaces_card_id: string | null;
  is_promotional: boolean;
  issued_at: Date;
  activated_at: Date | null;
  expires_at: Date | null;
  failed_pin_count: number;
  first_failed_at: Date | null;
  locked_until: Date | null;
  created_by: string | null;
  updated_at: Date | null;
}

export interface GiftCardTxRow {
  id: string;
  card_id: string;
  tx_type: string;
  amount: string;
  balance_after: string;
  branch_id: string | null;
  order_id: string | null;
  payment_id: string | null;
  method: string | null;
  funding_branch_id: string | null;
  idempotency_key: string;
  journal_entry_id: string | null;
  reason: string | null;
  created_by: string | null;
  created_at: Date;
}

export type SaleMethod = 'cash' | 'card' | 'bank_transfer' | 'promo';

const TENDER: Record<SaleMethod, MappingKey> = {
  cash: 'cash_drawer',
  card: 'card_clearing',
  bank_transfer: 'cash_main',
  promo: 'discount_promotions',
};

const PIN_WINDOW_MINUTES = 15;
const PIN_MAX_FAILS = 5;
const PIN_LOCK_MINUTES = 30;

export interface GiftCardRedeemInput {
  cardNumber: string;
  pin?: string | null;
  /* the bill amount asked from the card; a smaller balance is used up and the rest is paid another way */
  amount: string;
  branchId: string;
  orderId?: string | null;
  paymentId?: string | null;
  userId: string;
  idempotencyKey: string;
}

export interface GiftCardRedeemResult {
  tx_id: string;
  card_id: string;
  masked_number: string;
  requested_amount: string;
  applied_amount: string;
  /* still to be paid by another method */
  remaining_to_pay: string;
  balance_after: string;
  currency_code: string;
  status: CardStatus;
  /* the amount to debit on `gift_cards` in the book of the issuing branch */
  parts: AmountPart[];
  settlement_key: MappingKey;
  duplicate: boolean;
}

function publicCard(card: GiftCardRow, reveal = false) {
  const { pin_hash: pinHash, failed_pin_count: failed, ...rest } = card;

  void pinHash;
  void failed;

  return {
    ...rest,
    card_number: reveal ? card.card_number : maskCard(card.card_number),
    has_pin: card.pin_hash !== null,
  };
}

/*
 * LOY — gift cards (FR-LOY-009/010/011): a card is stored value sold for
 * money — a LIABILITY (gift_cards 2104001), not income. The card ledger is
 * append-only; the balance never goes below zero (row lock + CHECK); the
 * PIN is hashed and shown once; 5 wrong PINs in 15 minutes lock the card
 * for 30 minutes. Partial use is normal. A card is paid with by the POS as
 * the 'gift_card' payment method (redeemGiftCard), never in cash.
 */
@Injectable()
export class GiftCardsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly posting: PostingService,
    private readonly mappings: MappingsService,
    private readonly settings: LoyaltySettingsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ types ----------------------------- */

  async listTypes(activeOnly: boolean): Promise<GiftCardTypeRow[]> {
    const q = this.db()('loy_gift_card_types').withSchema(APP);

    if (activeOnly) void q.where({ is_active: true });

    return q.orderBy('name', 'asc').select<GiftCardTypeRow[]>('*');
  }

  private async requireType(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<GiftCardTypeRow> {
    const row = await db('loy_gift_card_types')
      .withSchema(APP)
      .where({ id })
      .select<GiftCardTypeRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'GIFTCARD_TYPE_NOT_FOUND',
        message: 'Gift card type was not found.',
      });
    }

    return row;
  }

  private async assertTypeRules(
    validityMonths: number | undefined,
    min: string | number | undefined,
    max: string | number | undefined,
    face: string | number | null | undefined,
  ): Promise<void> {
    const settings = await this.settings.current();

    if (
      validityMonths !== undefined &&
      validityMonths < settings.gc_min_validity_months
    ) {
      throw new UnprocessableEntityException({
        code: 'COUNTRY_RULE_VIOLATION',
        message: `A gift card must be valid for at least ${settings.gc_min_validity_months} months.`,
        minimum_months: settings.gc_min_validity_months,
      });
    }

    if (min !== undefined && max !== undefined && new Decimal(max).lt(min)) {
      throw new UnprocessableEntityException({
        code: 'GIFTCARD_RANGE_INVALID',
        message: 'The maximum amount cannot be below the minimum.',
      });
    }

    if (
      face !== undefined &&
      face !== null &&
      ((min !== undefined && new Decimal(face).lt(min)) ||
        (max !== undefined && new Decimal(face).gt(max)))
    ) {
      throw new UnprocessableEntityException({
        code: 'GIFTCARD_RANGE_INVALID',
        message: 'The face value must be inside the amount range.',
      });
    }
  }

  async createType(
    dto: CreateGiftCardTypeDto,
    user: AuthenticatedUserContext,
  ): Promise<GiftCardTypeRow> {
    await this.assertTypeRules(
      dto.validity_months,
      dto.min_amount ?? '1',
      dto.max_amount ?? '1000',
      dto.face_value,
    );

    const dup = await this.db()('loy_gift_card_types')
      .withSchema(APP)
      .whereRaw('lower(name) = lower(?)', [dto.name])
      .select<{ id: string }[]>('id')
      .first();

    if (dup) {
      throw new ConflictException({
        code: 'GIFTCARD_TYPE_EXISTS',
        message: 'A gift card type with this name already exists.',
      });
    }

    const [row] = await this.db()('loy_gift_card_types')
      .withSchema(APP)
      .insert({
        name: dto.name,
        face_value:
          dto.face_value === undefined ? null : String(dto.face_value),
        min_amount: String(dto.min_amount ?? '1'),
        max_amount: String(dto.max_amount ?? '1000'),
        validity_months: dto.validity_months,
        reloadable: dto.reloadable ?? false,
        pin_required: dto.pin_required ?? true,
        created_by: user.claims.sub,
      })
      .returning<GiftCardTypeRow[]>('*');

    await writeAudit(this.db(), {
      entityType: 'loy_gift_card_type',
      entityId: row.id,
      eventType: 'giftcard_type_created',
      after: { name: row.name, validity_months: row.validity_months },
      actorUserId: user.claims.sub,
    });

    return row;
  }

  async updateType(
    id: string,
    dto: UpdateGiftCardTypeDto,
    user: AuthenticatedUserContext,
  ): Promise<GiftCardTypeRow> {
    const before = await this.requireType(this.db(), id);

    await this.assertTypeRules(
      dto.validity_months,
      dto.min_amount ?? before.min_amount,
      dto.max_amount ?? before.max_amount,
      dto.face_value === undefined ? before.face_value : dto.face_value,
    );

    const patch: Record<string, unknown> = { updated_at: this.db().fn.now() };

    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.face_value !== undefined) patch.face_value = String(dto.face_value);
    if (dto.min_amount !== undefined) patch.min_amount = String(dto.min_amount);
    if (dto.max_amount !== undefined) patch.max_amount = String(dto.max_amount);
    if (dto.validity_months !== undefined)
      patch.validity_months = dto.validity_months;
    if (dto.reloadable !== undefined) patch.reloadable = dto.reloadable;
    if (dto.pin_required !== undefined) patch.pin_required = dto.pin_required;
    if (dto.is_active !== undefined) patch.is_active = dto.is_active;

    const [row] = await this.db()('loy_gift_card_types')
      .withSchema(APP)
      .where({ id })
      .update(patch)
      .returning<GiftCardTypeRow[]>('*');

    await writeAudit(this.db(), {
      entityType: 'loy_gift_card_type',
      entityId: id,
      eventType: 'giftcard_type_updated',
      before: {
        validity_months: before.validity_months,
        is_active: before.is_active,
      },
      after: { validity_months: row.validity_months, is_active: row.is_active },
      actorUserId: user.claims.sub,
    });

    return row;
  }

  /* ----------------------------- helpers ---------------------------- */

  private normalizeNumber(raw: string): string {
    /* scanners add spaces / control characters (FR-LOY-010) */
    // eslint-disable-next-line no-control-regex
    const cleaned = raw.replace(/[\u0000-\u001f\u007f\s-]/g, '');

    if (!isValidLuhn(cleaned) || cleaned.length !== 16) {
      throw new UnprocessableEntityException({
        code: 'GIFTCARD_NUMBER_INVALID',
        message: 'The card number is not correct.',
      });
    }

    return cleaned;
  }

  private newNumber(): string {
    let base = '';

    for (let i = 0; i < 15; i += 1) base += String(randomInt(0, 10));

    return `${base}${luhnCheckDigit(base)}`;
  }

  private newPin(): string {
    return String(randomInt(0, 10000)).padStart(4, '0');
  }

  /* a number nobody has; regenerated up to 3 times on a collision */
  private async freeNumber(trx: Knex.Transaction): Promise<string> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const candidate = this.newNumber();
      const taken = await trx('loy_gift_cards')
        .withSchema(APP)
        .where({ card_number: candidate })
        .select<{ id: string }[]>('id')
        .first();

      if (!taken) return candidate;
    }

    throw new ConflictException({
      code: 'GIFTCARD_NUMBER_COLLISION',
      message: 'Could not generate a free card number. Try again.',
    });
  }

  private statusFor(balance: Decimal, initial: Decimal): CardStatus {
    if (balance.lte(0)) return 'depleted';

    return balance.lt(initial) ? 'partially_used' : 'active';
  }

  private async lockCard(
    trx: Knex.Transaction,
    id: string,
  ): Promise<GiftCardRow> {
    const card = await trx('loy_gift_cards')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<GiftCardRow[]>('*')
      .first();

    if (!card) {
      throw new NotFoundException({
        code: 'GIFTCARD_NOT_FOUND',
        message: 'Gift card was not found.',
      });
    }

    return card;
  }

  private async cashSession(
    trx: Knex.Transaction,
    terminalId: string | undefined,
    branchId: string,
  ): Promise<void> {
    if (!terminalId) {
      throw new UnprocessableEntityException({
        code: 'GIFTCARD_TERMINAL_REQUIRED',
        message:
          'A cash operation goes through a terminal with an open cash session.',
      });
    }

    const session = await trx('ses_cash_sessions as cs')
      .withSchema(APP)
      .join('ses_shifts as s', 's.id', 'cs.shift_id')
      .where({
        'cs.terminal_id': terminalId,
        'cs.status': 'open',
        's.status': 'open',
        's.branch_id': branchId,
      })
      .select<{ id: string }[]>('cs.id')
      .first();

    if (!session) {
      throw new ConflictException({
        code: 'POS_NO_OPEN_SHIFT',
        message: 'Open a work period and cash session on this terminal.',
      });
    }
  }

  private async branchCurrency(
    trx: Knex.Transaction,
    branchId: string,
  ): Promise<string> {
    const branch = await trx('branches')
      .withSchema(APP)
      .where({ id: branchId })
      .select<{ currency_code: string }[]>('currency_code')
      .first();

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    return branch.currency_code;
  }

  /*
   * Money in (sale / reload) or back out (void): the card is a liability.
   *   in   Dr tender            Cr gift_cards
   *   out  Dr gift_cards        Cr tender
   * A promotional card has no payment: its counterpart is the promotion
   * discount.
   */
  private async postMoney(
    trx: Knex.Transaction,
    input: {
      branchId: string;
      amount: Decimal;
      method: SaleMethod;
      direction: 'in' | 'out';
      sourceEventId: string;
      description: string;
      userId: string;
    },
  ): Promise<string> {
    const tender = await this.mappings.resolveAccountId(
      TENDER[input.method],
      input.branchId,
      trx,
    );
    const liability = await this.mappings.resolveAccountId(
      'gift_cards',
      input.branchId,
      trx,
    );
    const amount = input.amount.toFixed(4);
    const inbound = input.direction === 'in';
    const entry = await this.posting.postEntry(
      trx,
      {
        entry_date: await dbToday(trx),
        entry_type:
          input.method === 'promo' ? 'manual' : inbound ? 'receipt' : 'payment',
        description: input.description,
        source_module: 'loy',
        source_event_id: input.sourceEventId,
        amounts_in: 'branch_currency',
        lines: [
          {
            account_id: inbound ? tender : liability,
            branch_id: input.branchId,
            debit: amount,
            description: input.description,
          },
          {
            account_id: inbound ? liability : tender,
            branch_id: input.branchId,
            credit: amount,
            description: input.description,
          },
        ],
      },
      input.userId,
    );

    return entry.id;
  }

  private async appendTx(
    trx: Knex.Transaction,
    input: {
      cardId: string;
      type: string;
      amount: Decimal;
      balanceAfter: Decimal;
      branchId?: string | null;
      orderId?: string | null;
      paymentId?: string | null;
      method?: string | null;
      fundingBranchId?: string | null;
      key: string;
      entryId?: string | null;
      reason?: string | null;
      userId: string | null;
    },
  ): Promise<GiftCardTxRow> {
    const [row] = await trx('loy_gift_card_transactions')
      .withSchema(APP)
      .insert({
        card_id: input.cardId,
        tx_type: input.type,
        amount: input.amount.toFixed(4),
        balance_after: input.balanceAfter.toFixed(4),
        branch_id: input.branchId ?? null,
        order_id: input.orderId ?? null,
        payment_id: input.paymentId ?? null,
        method: input.method ?? null,
        funding_branch_id: input.fundingBranchId ?? null,
        idempotency_key: input.key,
        journal_entry_id: input.entryId ?? null,
        reason: input.reason ?? null,
        created_by: input.userId,
      })
      .returning<GiftCardTxRow[]>('*');

    return row;
  }

  private checkAmount(type: GiftCardTypeRow, amount: Decimal): void {
    if (
      amount.lte(0) ||
      amount.decimalPlaces() > 3 ||
      amount.lt(type.min_amount) ||
      amount.gt(type.max_amount) ||
      (type.face_value !== null && !amount.eq(type.face_value))
    ) {
      throw new UnprocessableEntityException({
        code: 'INVALID_FACE_VALUE',
        message: 'The amount is not allowed for this gift card type.',
        min_amount: type.min_amount,
        max_amount: type.max_amount,
        face_value: type.face_value,
      });
    }
  }

  private assertSaleMethod(
    dto: { method: SaleMethod; reason?: string },
    user: AuthenticatedUserContext,
  ): void {
    if (dto.method === 'promo') {
      if (!can(user, 'giftcard.promo')) {
        throw new ForbiddenException({
          code: 'GIFTCARD_PROMO_NOT_ALLOWED',
          message:
            'Issuing a promotional card needs the giftcard.promo permission.',
        });
      }

      if (!dto.reason || dto.reason.trim().length < 3) {
        throw new UnprocessableEntityException({
          code: 'GIFTCARD_PROMO_REASON_REQUIRED',
          message: 'A promotional card needs a reason.',
        });
      }
    }
  }

  /* ------------------------ issue / activate / reload ---------------- */

  /*
   * Sells a new card and activates it in one step. Returns the PIN — shown
   * once; a replay of the same Idempotency-Key does not show it again.
   */
  async issue(
    dto: IssueGiftCardDto,
    key: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, dto.branch_id);
    this.assertSaleMethod(dto, user);

    const amount = new Decimal(dto.amount);

    return this.db().transaction(async (trx) => {
      const again = await trx('loy_gift_card_transactions')
        .withSchema(APP)
        .where({ idempotency_key: `issue:${key}` })
        .select<GiftCardTxRow[]>('*')
        .first();

      if (again) {
        const card = await trx('loy_gift_cards')
          .withSchema(APP)
          .where({ id: again.card_id })
          .select<GiftCardRow[]>('*')
          .first();

        return {
          card: card ? publicCard(card, true) : null,
          pin: null,
          duplicate: true,
        };
      }

      const type = await this.requireType(trx, dto.type_id);

      if (!type.is_active) {
        throw new UnprocessableEntityException({
          code: 'GIFTCARD_TYPE_INACTIVE',
          message: 'This gift card type is not on sale.',
        });
      }

      this.checkAmount(type, amount);

      if (dto.method === 'cash')
        await this.cashSession(trx, dto.terminal_id, dto.branch_id);

      const number = await this.freeNumber(trx);
      const pin = type.pin_required ? this.newPin() : null;
      const cardId = newId();
      const entryId = await this.postMoney(trx, {
        branchId: dto.branch_id,
        amount,
        method: dto.method,
        direction: 'in',
        sourceEventId: `giftcard:issue:${cardId}`,
        description: `Gift card sold ${maskCard(number)}`,
        userId: user.claims.sub,
      });
      const [card] = await trx('loy_gift_cards')
        .withSchema(APP)
        .insert({
          id: cardId,
          card_number: number,
          pin_hash: pin
            ? await argon2.hash(pin, { type: argon2.argon2id })
            : null,
          type_id: type.id,
          status: 'active',
          balance: amount.toFixed(4),
          initial_amount: amount.toFixed(4),
          currency_code: await this.branchCurrency(trx, dto.branch_id),
          issue_branch_id: dto.branch_id,
          buyer_customer_id: dto.buyer_customer_id ?? null,
          recipient_customer_id: dto.recipient_customer_id ?? null,
          is_promotional: dto.method === 'promo',
          activated_at: trx.fn.now(),
          expires_at: addMonths(new Date(), type.validity_months),
          created_by: user.claims.sub,
        })
        .returning<GiftCardRow[]>('*');

      await this.appendTx(trx, {
        cardId,
        type: 'issue',
        amount,
        balanceAfter: amount,
        branchId: dto.branch_id,
        method: dto.method,
        fundingBranchId: dto.branch_id,
        key: `issue:${key}`,
        entryId,
        reason: dto.reason,
        userId: user.claims.sub,
      });
      await writeAudit(trx, {
        entityType: 'loy_gift_card',
        entityId: cardId,
        eventType: 'giftcard_issued',
        after: {
          card: maskCard(number),
          amount: amount.toFixed(3),
          method: dto.method,
          branch_id: dto.branch_id,
          reason: dto.reason ?? null,
        },
        actorUserId: user.claims.sub,
      });

      return { card: publicCard(card, true), pin, duplicate: false };
    });
  }

  /* a printed card from a batch is activated when it is sold */
  async activate(
    cardId: string,
    dto: ActivateGiftCardDto,
    key: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, dto.branch_id);
    this.assertSaleMethod(dto, user);

    const amount = new Decimal(dto.amount);

    return this.db().transaction(async (trx) => {
      const again = await trx('loy_gift_card_transactions')
        .withSchema(APP)
        .where({ idempotency_key: `activate:${key}` })
        .select<GiftCardTxRow[]>('*')
        .first();

      if (again) {
        const done = await this.lockCard(trx, again.card_id);

        return { card: publicCard(done, true), pin: null, duplicate: true };
      }

      const card = await this.lockCard(trx, cardId);

      if (card.status !== 'issued') {
        throw new UnprocessableEntityException({
          code: 'GIFTCARD_ALREADY_ACTIVATED',
          message: 'Only a printed, unsold card can be activated.',
        });
      }

      const type = await this.requireType(trx, card.type_id);

      this.checkAmount(type, amount);

      if (dto.method === 'cash')
        await this.cashSession(trx, dto.terminal_id, dto.branch_id);

      const pin = type.pin_required ? this.newPin() : null;
      const entryId = await this.postMoney(trx, {
        branchId: dto.branch_id,
        amount,
        method: dto.method,
        direction: 'in',
        sourceEventId: `giftcard:activate:${card.id}`,
        description: `Gift card activated ${maskCard(card.card_number)}`,
        userId: user.claims.sub,
      });
      const [updated] = await trx('loy_gift_cards')
        .withSchema(APP)
        .where({ id: card.id })
        .update({
          status: 'active',
          balance: amount.toFixed(4),
          initial_amount: amount.toFixed(4),
          pin_hash: pin
            ? await argon2.hash(pin, { type: argon2.argon2id })
            : null,
          currency_code: await this.branchCurrency(trx, dto.branch_id),
          issue_branch_id: dto.branch_id,
          buyer_customer_id: dto.buyer_customer_id ?? null,
          recipient_customer_id: dto.recipient_customer_id ?? null,
          is_promotional: dto.method === 'promo',
          activated_at: trx.fn.now(),
          expires_at: addMonths(new Date(), type.validity_months),
          updated_at: trx.fn.now(),
        })
        .returning<GiftCardRow[]>('*');

      await this.appendTx(trx, {
        cardId: card.id,
        type: 'activate',
        amount,
        balanceAfter: amount,
        branchId: dto.branch_id,
        method: dto.method,
        fundingBranchId: dto.branch_id,
        key: `activate:${key}`,
        entryId,
        reason: dto.reason,
        userId: user.claims.sub,
      });
      await writeAudit(trx, {
        entityType: 'loy_gift_card',
        entityId: card.id,
        eventType: 'giftcard_activated',
        after: {
          card: maskCard(card.card_number),
          amount: amount.toFixed(3),
          method: dto.method,
        },
        actorUserId: user.claims.sub,
      });

      return { card: publicCard(updated, true), pin, duplicate: false };
    });
  }

  async reload(
    cardId: string,
    dto: ReloadGiftCardDto,
    key: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, dto.branch_id);
    this.assertSaleMethod(dto, user);

    const amount = new Decimal(dto.amount);

    return this.db().transaction(async (trx) => {
      const again = await trx('loy_gift_card_transactions')
        .withSchema(APP)
        .where({ idempotency_key: `reload:${key}` })
        .select<GiftCardTxRow[]>('*')
        .first();

      if (again) {
        return {
          card: publicCard(await this.lockCard(trx, again.card_id)),
          duplicate: true,
        };
      }

      const card = await this.lockCard(trx, cardId);
      const type = await this.requireType(trx, card.type_id);

      if (!type.reloadable) {
        throw new UnprocessableEntityException({
          code: 'GIFTCARD_RELOAD_NOT_ALLOWED',
          message: 'This gift card cannot be reloaded.',
        });
      }

      if (!['active', 'partially_used', 'depleted'].includes(card.status)) {
        throw new UnprocessableEntityException({
          code: 'GIFTCARD_NOT_RELOADABLE_STATE',
          message: 'Only an active or used-up card can be reloaded.',
          status: card.status,
        });
      }

      if (card.expires_at && new Date(card.expires_at) <= new Date()) {
        throw new UnprocessableEntityException({
          code: 'GIFTCARD_EXPIRED',
          message: 'This gift card has expired.',
          expires_at: card.expires_at,
        });
      }

      if (
        amount.lte(0) ||
        amount.decimalPlaces() > 3 ||
        amount.gt(type.max_amount)
      ) {
        throw new UnprocessableEntityException({
          code: 'INVALID_FACE_VALUE',
          message: 'The amount is not allowed for this gift card type.',
          max_amount: type.max_amount,
        });
      }

      if (dto.method === 'cash')
        await this.cashSession(trx, dto.terminal_id, dto.branch_id);

      /* the liability of a reload sits in the book that took the money */
      const entryId = await this.postMoney(trx, {
        branchId: dto.branch_id,
        amount,
        method: dto.method,
        direction: 'in',
        sourceEventId: `giftcard:reload:${card.id}:${key}`,
        description: `Gift card reload ${maskCard(card.card_number)}`,
        userId: user.claims.sub,
      });
      const balance = new Decimal(card.balance).plus(amount);
      const initial = new Decimal(card.initial_amount).plus(amount);
      const [updated] = await trx('loy_gift_cards')
        .withSchema(APP)
        .where({ id: card.id })
        .update({
          balance: balance.toFixed(4),
          initial_amount: initial.toFixed(4),
          status: this.statusFor(balance, initial),
          updated_at: trx.fn.now(),
        })
        .returning<GiftCardRow[]>('*');

      await this.appendTx(trx, {
        cardId: card.id,
        type: 'reload',
        amount,
        balanceAfter: balance,
        branchId: dto.branch_id,
        method: dto.method,
        fundingBranchId: dto.branch_id,
        key: `reload:${key}`,
        entryId,
        reason: dto.reason,
        userId: user.claims.sub,
      });

      return { card: publicCard(updated), duplicate: false };
    });
  }

  /* ------------------------ lookup / balance ------------------------- */

  /*
   * PIN check on its own connection, BEFORE any lock of the card: a wrong
   * answer must be counted even when the payment around it rolls back.
   */
  private async verifyPin(
    card: GiftCardRow,
    pin: string | null | undefined,
  ): Promise<void> {
    const type = await this.requireType(this.db(), card.type_id);

    if (card.locked_until && new Date(card.locked_until) > new Date()) {
      throw new ForbiddenException({
        code: 'GIFTCARD_LOCKED',
        message: 'This card is temporarily locked after wrong PIN attempts.',
        locked_until: card.locked_until,
      });
    }

    if (!type.pin_required) return;

    let ok = false;

    if (pin && card.pin_hash) {
      try {
        ok = await argon2.verify(card.pin_hash, pin);
      } catch {
        ok = false;
      }
    }

    if (ok) {
      if (card.failed_pin_count > 0) {
        await this.db()('loy_gift_cards')
          .withSchema(APP)
          .where({ id: card.id })
          .update({ failed_pin_count: 0, first_failed_at: null });
      }

      return;
    }

    const windowStart = new Date(Date.now() - PIN_WINDOW_MINUTES * 60_000);
    const inWindow =
      card.first_failed_at !== null &&
      new Date(card.first_failed_at) > windowStart;
    const count = inWindow ? card.failed_pin_count + 1 : 1;
    const lock = count >= PIN_MAX_FAILS;

    await this.db()('loy_gift_cards')
      .withSchema(APP)
      .where({ id: card.id })
      .update({
        failed_pin_count: lock ? 0 : count,
        first_failed_at: lock
          ? null
          : inWindow
            ? card.first_failed_at
            : new Date(),
        locked_until: lock
          ? new Date(Date.now() + PIN_LOCK_MINUTES * 60_000)
          : card.locked_until,
      });

    if (lock) {
      await writeEvent(this.db(), {
        type: 'giftcard_pin_lockout',
        severity: 'critical',
        branchId: card.issue_branch_id,
        payload: { card: maskCard(card.card_number), card_id: card.id },
      });
    }

    throw new UnprocessableEntityException({
      code: 'GIFTCARD_INVALID_PIN',
      message: 'The card number or PIN is not correct.',
    });
  }

  private assertUsableState(card: GiftCardRow): void {
    if (card.status === 'issued') {
      throw new UnprocessableEntityException({
        code: 'GIFTCARD_NOT_ACTIVATED',
        message: 'This card is not active.',
      });
    }

    if (card.status === 'blocked' || card.status === 'voided') {
      throw new ForbiddenException({
        code: 'GIFTCARD_BLOCKED',
        message: 'This card is blocked.',
      });
    }

    if (
      card.status === 'expired' ||
      (card.expires_at && new Date(card.expires_at) <= new Date())
    ) {
      throw new UnprocessableEntityException({
        code: 'GIFTCARD_EXPIRED',
        message: 'This gift card has expired.',
        expires_at: card.expires_at,
      });
    }
  }

  private async findByNumber(number: string): Promise<GiftCardRow> {
    const card = await this.db()('loy_gift_cards')
      .withSchema(APP)
      .where({ card_number: number })
      .select<GiftCardRow[]>('*')
      .first();

    /* the same neutral answer for a card that does not exist */
    if (!card) {
      throw new NotFoundException({
        code: 'GIFTCARD_NOT_FOUND',
        message: 'Gift card was not found.',
      });
    }

    return card;
  }

  async balanceInquiry(dto: BalanceInquiryDto) {
    const card = await this.findByNumber(this.normalizeNumber(dto.card_number));

    this.assertUsableState(card);
    await this.verifyPin(card, dto.pin);

    return {
      card_id: card.id,
      masked_number: maskCard(card.card_number),
      status: card.status,
      balance: card.balance,
      currency_code: card.currency_code,
      expires_at: card.expires_at,
    };
  }

  /* a scanner / camera reads the barcode: validate it and show the balance */
  async scan(code: string, pin?: string) {
    return this.balanceInquiry({ card_number: code, pin });
  }

  /* ------------------------------ redeem ----------------------------- */

  /*
   * The 'gift_card' POS payment method. Deducts min(amount, balance) —
   * a smaller balance is used up and the rest stays to pay another way.
   * Call it inside the payment's transaction; the sale entry debits
   * `gift_cards` in the book of the issuing branch (`parts`).
   */
  async redeemGiftCard(
    trx: Knex.Transaction,
    input: GiftCardRedeemInput,
  ): Promise<GiftCardRedeemResult> {
    const key = `redeem:${input.idempotencyKey}`;
    const again = await trx('loy_gift_card_transactions')
      .withSchema(APP)
      .where({ idempotency_key: key })
      .select<GiftCardTxRow[]>('*')
      .first();
    const requested = new Decimal(input.amount);

    if (again) {
      const card = await trx('loy_gift_cards')
        .withSchema(APP)
        .where({ id: again.card_id })
        .select<GiftCardRow[]>('*')
        .first();

      return this.redeemResult(card as GiftCardRow, again, requested, true);
    }

    if (requested.lte(0)) {
      throw new UnprocessableEntityException({
        code: 'GIFTCARD_AMOUNT_INVALID',
        message: 'The amount must be greater than zero.',
      });
    }

    const found = await this.findByNumber(
      this.normalizeNumber(input.cardNumber),
    );

    this.assertUsableState(found);
    await this.verifyPin(found, input.pin);

    const card = await this.lockCard(trx, found.id);

    this.assertUsableState(card);

    const balance = new Decimal(card.balance);

    if (balance.lte(0)) {
      throw new ConflictException({
        code: 'INSUFFICIENT_BALANCE',
        message: 'This card has no balance left.',
      });
    }

    const applied = Decimal.min(requested, balance);
    const next = balance.minus(applied);
    const status = this.statusFor(next, new Decimal(card.initial_amount));

    await trx('loy_gift_cards')
      .withSchema(APP)
      .where({ id: card.id })
      .update({ balance: next.toFixed(4), status, updated_at: trx.fn.now() });

    const tx = await this.appendTx(trx, {
      cardId: card.id,
      type: 'redeem',
      amount: applied.negated(),
      balanceAfter: next,
      branchId: input.branchId,
      orderId: input.orderId,
      paymentId: input.paymentId,
      fundingBranchId: card.issue_branch_id,
      key,
      userId: input.userId,
    });

    return this.redeemResult(
      { ...card, balance: next.toFixed(4), status },
      tx,
      requested,
      false,
    );
  }

  private redeemResult(
    card: GiftCardRow,
    tx: GiftCardTxRow,
    requested: Decimal,
    duplicate: boolean,
  ): GiftCardRedeemResult {
    const applied = new Decimal(tx.amount).abs();

    return {
      tx_id: tx.id,
      card_id: card.id,
      masked_number: maskCard(card.card_number),
      requested_amount: requested.toFixed(4),
      applied_amount: applied.toFixed(4),
      remaining_to_pay: Decimal.max(0, requested.minus(applied)).toFixed(4),
      balance_after: tx.balance_after,
      currency_code: card.currency_code,
      status: card.status,
      parts: card.issue_branch_id
        ? [{ branch_id: card.issue_branch_id, amount: applied.toFixed(4) }]
        : [],
      settlement_key: 'gift_cards',
      duplicate,
    };
  }

  /*
   * A refund of an invoice paid (partly) with a card gives the money back
   * to the SAME card when it is still usable, to a NEW card when it is
   * blocked / expired — never in cash (FR-LOY-009). The sale refund entry
   * credits `gift_cards` in `parts`' books.
   */
  async restoreGiftCardRedemption(
    trx: Knex.Transaction,
    input: {
      paymentId?: string | null;
      redeemTxId?: string | null;
      amount?: string | null;
      refundId?: string | null;
      userId: string;
      reason?: string | null;
    },
  ) {
    if (!input.paymentId && !input.redeemTxId) {
      throw new UnprocessableEntityException({
        code: 'LOY_RESTORE_REFERENCE_REQUIRED',
        message: 'Give the payment id or the redemption id to restore.',
      });
    }

    const redeem = await trx('loy_gift_card_transactions')
      .withSchema(APP)
      .where({ tx_type: 'redeem' })
      .andWhere((builder) => {
        if (input.redeemTxId) void builder.where('id', input.redeemTxId);
        else void builder.where('payment_id', input.paymentId as string);
      })
      .select<GiftCardTxRow[]>('*')
      .first();

    if (!redeem) return null;

    const key = `restore:${input.refundId ?? redeem.id}`;
    const done = await trx('loy_gift_card_transactions')
      .withSchema(APP)
      .where({ idempotency_key: key })
      .select<GiftCardTxRow[]>('*')
      .first();

    if (done) {
      return {
        card_id: done.card_id,
        restored_amount: new Decimal(done.amount).abs().toFixed(4),
        replacement_card: null,
        parts: [] as AmountPart[],
        settlement_key: 'gift_cards' as MappingKey,
        duplicate: true,
      };
    }

    const card = await this.lockCard(trx, redeem.card_id);
    const already = await trx('loy_gift_card_transactions')
      .withSchema(APP)
      .where({
        card_id: card.id,
        tx_type: 'restore',
        payment_id: redeem.payment_id,
      })
      .sum<{ total: string | null }[]>('amount as total')
      .first();
    const left = new Decimal(redeem.amount).abs().minus(already?.total ?? 0);
    const amount = input.amount ? Decimal.min(left, input.amount) : left;

    if (amount.lte(0)) {
      throw new UnprocessableEntityException({
        code: 'REFUND_EXCEEDS_PAID_AMOUNT',
        message: 'Nothing is left to give back to this card.',
      });
    }

    const reason = input.reason ?? 'Refund of an invoice paid with a gift card';
    const usable =
      ['active', 'partially_used', 'depleted'].includes(card.status) &&
      !(card.expires_at && new Date(card.expires_at) <= new Date());
    const parts: AmountPart[] = card.issue_branch_id
      ? [{ branch_id: card.issue_branch_id, amount: amount.toFixed(4) }]
      : [];

    if (usable) {
      const balance = new Decimal(card.balance).plus(amount);
      const status = this.statusFor(balance, new Decimal(card.initial_amount));

      await trx('loy_gift_cards')
        .withSchema(APP)
        .where({ id: card.id })
        .update({
          balance: balance.toFixed(4),
          status,
          updated_at: trx.fn.now(),
        });
      await this.appendTx(trx, {
        cardId: card.id,
        type: 'restore',
        amount,
        balanceAfter: balance,
        branchId: redeem.branch_id,
        orderId: redeem.order_id,
        paymentId: redeem.payment_id,
        fundingBranchId: card.issue_branch_id,
        key,
        reason,
        userId: input.userId,
      });

      return {
        card_id: card.id,
        restored_amount: amount.toFixed(4),
        replacement_card: null,
        parts,
        settlement_key: 'gift_cards' as MappingKey,
        duplicate: false,
      };
    }

    /* the old card cannot take it: a replacement card, same liability branch */
    const type = await this.requireType(trx, card.type_id);
    const number = await this.freeNumber(trx);
    const pin = type.pin_required ? this.newPin() : null;
    const [fresh] = await trx('loy_gift_cards')
      .withSchema(APP)
      .insert({
        card_number: number,
        pin_hash: pin
          ? await argon2.hash(pin, { type: argon2.argon2id })
          : null,
        type_id: card.type_id,
        status: 'active',
        balance: amount.toFixed(4),
        initial_amount: amount.toFixed(4),
        currency_code: card.currency_code,
        issue_branch_id: card.issue_branch_id,
        replaces_card_id: card.id,
        recipient_customer_id: card.recipient_customer_id,
        activated_at: trx.fn.now(),
        expires_at: addMonths(new Date(), type.validity_months),
        created_by: input.userId,
      })
      .returning<GiftCardRow[]>('*');

    await this.appendTx(trx, {
      cardId: card.id,
      type: 'restore',
      amount: new Decimal(0),
      balanceAfter: new Decimal(card.balance),
      branchId: redeem.branch_id,
      orderId: redeem.order_id,
      paymentId: redeem.payment_id,
      key,
      reason: `${reason} — moved to a replacement card`,
      userId: input.userId,
    });
    await this.appendTx(trx, {
      cardId: fresh.id,
      type: 'transfer_in',
      amount,
      balanceAfter: amount,
      branchId: redeem.branch_id,
      fundingBranchId: card.issue_branch_id,
      key: `${key}:new`,
      reason,
      userId: input.userId,
    });

    return {
      card_id: card.id,
      restored_amount: amount.toFixed(4),
      replacement_card: { ...publicCard(fresh, true), pin },
      parts,
      settlement_key: 'gift_cards' as MappingKey,
      duplicate: false,
    };
  }

  /* ------------------------ block / void / replace ------------------- */

  async block(
    cardId: string,
    reason: string,
    block: boolean,
    user: AuthenticatedUserContext,
  ) {
    return this.db().transaction(async (trx) => {
      const card = await this.lockCard(trx, cardId);

      if (block) {
        if (card.status === 'blocked' || card.status === 'voided') {
          throw new ConflictException({
            code: 'GIFTCARD_ALREADY_BLOCKED',
            message: 'The card is already blocked.',
          });
        }
      } else if (card.status !== 'blocked') {
        throw new ConflictException({
          code: 'GIFTCARD_NOT_BLOCKED',
          message: 'The card is not blocked.',
        });
      }

      const [updated] = await trx('loy_gift_cards')
        .withSchema(APP)
        .where({ id: card.id })
        .update({
          status: block ? 'blocked' : (card.blocked_prev_status ?? 'active'),
          blocked_prev_status: block ? card.status : null,
          updated_at: trx.fn.now(),
        })
        .returning<GiftCardRow[]>('*');

      await this.appendTx(trx, {
        cardId: card.id,
        type: block ? 'block' : 'unblock',
        amount: new Decimal(0),
        balanceAfter: new Decimal(card.balance),
        key: `${block ? 'block' : 'unblock'}:${newId()}`,
        reason,
        userId: user.claims.sub,
      });
      await writeAudit(trx, {
        entityType: 'loy_gift_card',
        entityId: card.id,
        eventType: block ? 'giftcard_blocked' : 'giftcard_unblocked',
        after: { card: maskCard(card.card_number), reason },
        actorUserId: user.claims.sub,
      });

      return publicCard(updated);
    });
  }

  /*
   * A sale cancelled before the card was used: the card is voided and the
   * sale entry reversed. A used card is a refund case, not a cancellation.
   */
  async voidCard(
    cardId: string,
    reason: string,
    terminalId: string | undefined,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    return this.db().transaction(async (trx) => {
      const card = await this.lockCard(trx, cardId);

      if (card.issue_branch_id)
        assertBranchInScope(scope, card.issue_branch_id);

      const sale = await trx('loy_gift_card_transactions')
        .withSchema(APP)
        .where({ card_id: card.id })
        .whereIn('tx_type', ['issue', 'activate'])
        .select<GiftCardTxRow[]>('*')
        .first();
      const movements = await trx('loy_gift_card_transactions')
        .withSchema(APP)
        .where({ card_id: card.id })
        .whereIn('tx_type', ['redeem', 'reload', 'restore', 'cash_refund'])
        .count<{ count: string }[]>('id as count')
        .first();

      if (
        !sale ||
        card.status !== 'active' ||
        Number(movements?.count ?? 0) > 0 ||
        !new Decimal(card.balance).eq(card.initial_amount)
      ) {
        throw new UnprocessableEntityException({
          code: 'GIFTCARD_VOID_NOT_ALLOWED',
          message:
            'Only an unused active card can be voided; a used card is a refund.',
        });
      }

      const method = (sale.method ?? 'cash') as SaleMethod;
      const branchId = sale.branch_id as string;

      if (method === 'cash') await this.cashSession(trx, terminalId, branchId);

      const amount = new Decimal(card.balance);
      const entryId = await this.postMoney(trx, {
        branchId,
        amount,
        method,
        direction: 'out',
        sourceEventId: `giftcard:void:${card.id}`,
        description: `Gift card sale cancelled ${maskCard(card.card_number)}`,
        userId: user.claims.sub,
      });
      const [updated] = await trx('loy_gift_cards')
        .withSchema(APP)
        .where({ id: card.id })
        .update({ status: 'voided', balance: '0', updated_at: trx.fn.now() })
        .returning<GiftCardRow[]>('*');

      await this.appendTx(trx, {
        cardId: card.id,
        type: 'void',
        amount: amount.negated(),
        balanceAfter: new Decimal(0),
        branchId,
        method,
        key: `void:${card.id}`,
        entryId,
        reason,
        userId: user.claims.sub,
      });
      await writeAudit(trx, {
        entityType: 'loy_gift_card',
        entityId: card.id,
        eventType: 'giftcard_voided',
        after: { card: maskCard(card.card_number), reason },
        actorUserId: user.claims.sub,
      });

      return publicCard(updated);
    });
  }

  /* lost card: the old one is blocked, its balance moves to a new one (two opposite entries) */
  async replace(
    cardId: string,
    reason: string,
    user: AuthenticatedUserContext,
  ) {
    return this.db().transaction(async (trx) => {
      const card = await this.lockCard(trx, cardId);

      if (!['active', 'partially_used', 'blocked'].includes(card.status)) {
        throw new UnprocessableEntityException({
          code: 'GIFTCARD_REPLACE_NOT_ALLOWED',
          message:
            'Only an active or blocked card with a balance can be replaced.',
          status: card.status,
        });
      }

      const balance = new Decimal(card.balance);

      if (balance.lte(0)) {
        throw new UnprocessableEntityException({
          code: 'GIFTCARD_REPLACE_NOT_ALLOWED',
          message: 'The card has no balance to move.',
        });
      }

      const type = await this.requireType(trx, card.type_id);
      const number = await this.freeNumber(trx);
      const pin = type.pin_required ? this.newPin() : null;

      await trx('loy_gift_cards')
        .withSchema(APP)
        .where({ id: card.id })
        .update({
          status: 'blocked',
          blocked_prev_status: card.blocked_prev_status ?? card.status,
          balance: '0',
          updated_at: trx.fn.now(),
        });

      const [fresh] = await trx('loy_gift_cards')
        .withSchema(APP)
        .insert({
          card_number: number,
          pin_hash: pin
            ? await argon2.hash(pin, { type: argon2.argon2id })
            : null,
          type_id: card.type_id,
          status: this.statusFor(balance, new Decimal(card.initial_amount)),
          balance: balance.toFixed(4),
          initial_amount: card.initial_amount,
          currency_code: card.currency_code,
          issue_branch_id: card.issue_branch_id,
          replaces_card_id: card.id,
          buyer_customer_id: card.buyer_customer_id,
          recipient_customer_id: card.recipient_customer_id,
          is_promotional: card.is_promotional,
          activated_at: trx.fn.now(),
          expires_at: card.expires_at,
          created_by: user.claims.sub,
        })
        .returning<GiftCardRow[]>('*');

      await this.appendTx(trx, {
        cardId: card.id,
        type: 'transfer_out',
        amount: balance.negated(),
        balanceAfter: new Decimal(0),
        key: `transfer-out:${card.id}`,
        reason,
        userId: user.claims.sub,
      });
      await this.appendTx(trx, {
        cardId: fresh.id,
        type: 'transfer_in',
        amount: balance,
        balanceAfter: balance,
        key: `transfer-in:${fresh.id}`,
        reason,
        userId: user.claims.sub,
      });
      await writeAudit(trx, {
        entityType: 'loy_gift_card',
        entityId: card.id,
        eventType: 'giftcard_replaced',
        after: {
          old: maskCard(card.card_number),
          new: maskCard(number),
          reason,
        },
        actorUserId: user.claims.sub,
      });

      return { old_card_id: card.id, card: publicCard(fresh, true), pin };
    });
  }

  /*
   * FR-LOY-011: a small remaining balance may be paid back in cash where the
   * settings allow it (threshold > 0). The cash leaves the drawer of the
   * paying terminal; the liability falls in the issuing branch's books.
   */
  async cashRefund(
    cardId: string,
    dto: CashRefundDto,
    key: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, dto.branch_id);

    return this.db().transaction(async (trx) => {
      const txKey = `cash-refund:${key}`;
      const again = await trx('loy_gift_card_transactions')
        .withSchema(APP)
        .where({ idempotency_key: txKey })
        .select<GiftCardTxRow[]>('*')
        .first();

      if (again) {
        return {
          card: publicCard(await this.lockCard(trx, again.card_id)),
          duplicate: true,
        };
      }

      const settings = await this.settings.current(trx);
      const threshold = new Decimal(settings.gc_cash_refund_threshold);

      if (threshold.lte(0)) {
        throw new UnprocessableEntityException({
          code: 'FEATURE_PROHIBITED_IN_COUNTRY',
          message: 'Cash refund of a gift card balance is not enabled.',
        });
      }

      const card = await this.lockCard(trx, cardId);

      if (!['active', 'partially_used'].includes(card.status)) {
        throw new UnprocessableEntityException({
          code: 'GIFTCARD_NOT_ACTIVATED',
          message: 'Only an active card can be paid back.',
        });
      }

      const balance = new Decimal(card.balance);

      if (balance.lte(0) || balance.gt(threshold)) {
        throw new UnprocessableEntityException({
          code: 'CASH_REFUND_THRESHOLD_NOT_MET',
          message:
            'The balance is above the amount that may be paid back in cash.',
          balance: balance.toFixed(4),
          threshold: threshold.toFixed(4),
        });
      }

      await this.cashSession(trx, dto.terminal_id, dto.branch_id);

      const liability = await this.mappings.resolveAccountId(
        'gift_cards',
        card.issue_branch_id ?? dto.branch_id,
        trx,
      );
      const cash = await this.mappings.resolveAccountId(
        'cash_drawer',
        dto.branch_id,
        trx,
      );
      const amount = balance.toFixed(4);
      const entry = await this.posting.postEntry(
        trx,
        {
          entry_date: await dbToday(trx),
          entry_type: 'payment',
          description: `Gift card balance paid back ${maskCard(card.card_number)}`,
          source_module: 'loy',
          source_event_id: `giftcard:cash-refund:${card.id}:${key}`,
          amounts_in: 'branch_currency',
          lines: [
            {
              account_id: liability,
              branch_id: card.issue_branch_id ?? dto.branch_id,
              debit: amount,
              description: 'Gift card balance paid back',
            },
            {
              account_id: cash,
              branch_id: dto.branch_id,
              credit: amount,
              description: 'Gift card balance paid back',
            },
          ],
        },
        user.claims.sub,
      );
      const [updated] = await trx('loy_gift_cards')
        .withSchema(APP)
        .where({ id: card.id })
        .update({ status: 'depleted', balance: '0', updated_at: trx.fn.now() })
        .returning<GiftCardRow[]>('*');

      await this.appendTx(trx, {
        cardId: card.id,
        type: 'cash_refund',
        amount: balance.negated(),
        balanceAfter: new Decimal(0),
        branchId: dto.branch_id,
        method: 'cash',
        fundingBranchId: card.issue_branch_id,
        key: txKey,
        entryId: entry.id,
        reason: dto.reason,
        userId: user.claims.sub,
      });
      await writeAudit(trx, {
        entityType: 'loy_gift_card',
        entityId: card.id,
        eventType: 'giftcard_cash_refund',
        after: { card: maskCard(card.card_number), amount, reason: dto.reason },
        actorUserId: user.claims.sub,
      });

      return { card: publicCard(updated), duplicate: false };
    });
  }

  /* a manager extends a card that is about to expire (or reopens an expired one) */
  async extend(
    cardId: string,
    dto: ExtendGiftCardDto,
    user: AuthenticatedUserContext,
  ) {
    return this.db().transaction(async (trx) => {
      const card = await this.lockCard(trx, cardId);
      const date = new Date(dto.new_expires_at);

      if (Number.isNaN(date.getTime()) || date <= new Date()) {
        throw new UnprocessableEntityException({
          code: 'GIFTCARD_EXPIRY_INVALID',
          message: 'The new expiry must be in the future.',
        });
      }

      if (
        card.expires_at &&
        date <= new Date(card.expires_at) &&
        card.status !== 'expired'
      ) {
        throw new UnprocessableEntityException({
          code: 'GIFTCARD_EXPIRY_NOT_LATER',
          message: 'The new expiry must be later than the current one.',
        });
      }

      if (['issued', 'voided'].includes(card.status)) {
        throw new UnprocessableEntityException({
          code: 'GIFTCARD_NOT_ACTIVATED',
          message: 'This card is not active.',
        });
      }

      const balance = new Decimal(card.balance);
      const [updated] = await trx('loy_gift_cards')
        .withSchema(APP)
        .where({ id: card.id })
        .update({
          expires_at: date,
          status:
            card.status === 'expired'
              ? this.statusFor(balance, new Decimal(card.initial_amount))
              : card.status,
          updated_at: trx.fn.now(),
        })
        .returning<GiftCardRow[]>('*');

      await writeAudit(trx, {
        entityType: 'loy_gift_card',
        entityId: card.id,
        eventType: 'giftcard_expiry_extended',
        before: { expires_at: card.expires_at },
        after: { expires_at: date.toISOString(), reason: dto.reason },
        actorUserId: user.claims.sub,
      });

      return publicCard(updated);
    });
  }

  /* ----------------------------- batches ----------------------------- */

  async createBatch(
    dto: CreateGiftCardBatchDto,
    user: AuthenticatedUserContext,
  ) {
    return this.db().transaction(async (trx) => {
      const type = await this.requireType(trx, dto.type_id);
      const today = await dbToday(trx);
      const seq = await trx('loy_gift_card_batches')
        .withSchema(APP)
        .count<{ count: string }[]>('id as count')
        .first();
      const batchNo = `GCB-${today.replace(/-/g, '')}-${String(Number(seq?.count ?? 0) + 1).padStart(3, '0')}`;
      const currency = await trx('branches')
        .withSchema(APP)
        .orderBy('created_at', 'asc')
        .select<{ currency_code: string }[]>('currency_code')
        .first();
      const [batch] = await trx('loy_gift_card_batches')
        .withSchema(APP)
        .insert({
          batch_no: batchNo,
          type_id: type.id,
          quantity: dto.quantity,
          created_by: user.claims.sub,
        })
        .returning<{ id: string; batch_no: string; quantity: number }[]>('*');
      const numbers = new Set<string>();

      while (numbers.size < dto.quantity) numbers.add(this.newNumber());

      const list = [...numbers];
      const taken = await trx('loy_gift_cards')
        .withSchema(APP)
        .whereIn('card_number', list)
        .select<{ card_number: string }[]>('card_number');

      if (taken.length > 0) {
        throw new ConflictException({
          code: 'GIFTCARD_NUMBER_COLLISION',
          message: 'Could not generate free card numbers. Try again.',
        });
      }

      for (let i = 0; i < list.length; i += 500) {
        await trx('loy_gift_cards')
          .withSchema(APP)
          .insert(
            list.slice(i, i + 500).map((number) => ({
              card_number: number,
              type_id: type.id,
              batch_id: batch.id,
              status: 'issued',
              balance: '0',
              initial_amount: '0',
              currency_code: currency?.currency_code ?? 'JOD',
              created_by: user.claims.sub,
            })),
          );
      }

      await writeAudit(trx, {
        entityType: 'loy_gift_card_batch',
        entityId: batch.id,
        eventType: 'giftcard_batch_created',
        after: {
          batch_no: batch.batch_no,
          quantity: batch.quantity,
          type: type.name,
        },
        actorUserId: user.claims.sub,
      });

      return batch;
    });
  }

  async listBatches(page: number, limit: number) {
    const base = this.db()('loy_gift_card_batches as b')
      .withSchema(APP)
      .join('loy_gift_card_types as t', 't.id', 'b.type_id');
    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('b.id as count');
    const items = await base
      .clone()
      .select('b.*', 't.name as type_name')
      .orderBy('b.created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  /* the printer's file: number + barcode value, never a PIN */
  async exportBatch(
    batchId: string,
    user: AuthenticatedUserContext,
  ): Promise<string> {
    const batch = await this.db()('loy_gift_card_batches')
      .withSchema(APP)
      .where({ id: batchId })
      .select<{ id: string; batch_no: string }[]>('id', 'batch_no')
      .first();

    if (!batch) {
      throw new NotFoundException({
        code: 'GIFTCARD_BATCH_NOT_FOUND',
        message: 'Batch was not found.',
      });
    }

    const cards = await this.db()('loy_gift_cards')
      .withSchema(APP)
      .where({ batch_id: batchId })
      .orderBy('card_number', 'asc')
      .select<{ card_number: string; status: string }[]>(
        'card_number',
        'status',
      );

    await this.db()('loy_gift_card_batches')
      .withSchema(APP)
      .where({ id: batchId })
      .update({ exported_at: this.db().fn.now() });
    await writeAudit(this.db(), {
      entityType: 'loy_gift_card_batch',
      entityId: batchId,
      eventType: 'giftcard_batch_exported',
      after: { batch_no: batch.batch_no, cards: cards.length },
      actorUserId: user.claims.sub,
    });

    return toCsv(
      ['batch_no', 'card_number', 'barcode_value', 'barcode_format', 'status'],
      cards.map((card) => ({
        batch_no: batch.batch_no,
        card_number: card.card_number,
        barcode_value: card.card_number,
        barcode_format: 'CODE128',
        status: card.status,
      })),
    );
  }

  /* ------------------------------ reads ------------------------------ */

  async list(query: ListGiftCardsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const base = this.db()('loy_gift_cards as c')
      .withSchema(APP)
      .join('loy_gift_card_types as t', 't.id', 'c.type_id');

    if (query.status) void base.where('c.status', query.status);
    if (query.type_id) void base.where('c.type_id', query.type_id);
    if (query.batch_id) void base.where('c.batch_id', query.batch_id);
    if (query.last4)
      void base.whereRaw('right(c.card_number, 4) = ?', [query.last4]);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('c.id as count');
    const rows = await base
      .clone()
      .select<(GiftCardRow & { type_name: string })[]>(
        'c.*',
        't.name as type_name',
      )
      .orderBy('c.issued_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return {
      items: rows.map((row) => publicCard(row)),
      total: Number(count),
      page,
      limit,
    };
  }

  async get(id: string) {
    const card = await this.db()('loy_gift_cards')
      .withSchema(APP)
      .where({ id })
      .select<GiftCardRow[]>('*')
      .first();

    if (!card) {
      throw new NotFoundException({
        code: 'GIFTCARD_NOT_FOUND',
        message: 'Gift card was not found.',
      });
    }

    return publicCard(card);
  }

  async transactions(id: string, page: number, limit: number) {
    await this.get(id);

    const base = this.db()('loy_gift_card_transactions')
      .withSchema(APP)
      .where({ card_id: id });
    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('id as count');
    const items = await base
      .clone()
      .select<GiftCardTxRow[]>('*')
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  /* ----------------------------- expiry job -------------------------- */

  /*
   * Cards past their date become 'expired'. With breakage enabled the
   * unused balance becomes income (Dr gift_cards, Cr expired income);
   * otherwise it stays as a liability and a manager may extend the card.
   */
  async expireDue(): Promise<number> {
    const due = await this.db()('loy_gift_cards')
      .withSchema(APP)
      .whereIn('status', ['active', 'partially_used', 'depleted'])
      .andWhere('expires_at', '<=', this.db().fn.now())
      .orderBy('expires_at', 'asc')
      .limit(500)
      .select<{ id: string }[]>('id');
    let done = 0;

    for (const row of due) {
      try {
        await this.db().transaction(async (trx) => {
          const card = await this.lockCard(trx, row.id);

          if (
            !['active', 'partially_used', 'depleted'].includes(card.status) ||
            !card.expires_at ||
            new Date(card.expires_at) > new Date()
          ) {
            return;
          }

          const settings = await this.settings.current(trx);
          const balance = new Decimal(card.balance);
          let entryId: string | null = null;
          let moved = new Decimal(0);

          if (
            settings.gc_breakage_enabled &&
            balance.gt(0) &&
            card.issue_branch_id
          ) {
            const liability = await this.mappings.resolveAccountId(
              'gift_cards',
              card.issue_branch_id,
              trx,
            );
            const income = await this.mappings.resolveAccountId(
              'loyalty_expired_income',
              card.issue_branch_id,
              trx,
            );
            const entry = await this.posting.postEntry(
              trx,
              {
                entry_date: await dbToday(trx),
                entry_type: 'manual',
                description: `Gift card expired ${maskCard(card.card_number)}`,
                source_module: 'loy',
                source_event_id: `giftcard:expire:${card.id}`,
                amounts_in: 'branch_currency',
                lines: [
                  {
                    account_id: liability,
                    branch_id: card.issue_branch_id,
                    debit: balance.toFixed(4),
                    description: 'Gift card expired',
                  },
                  {
                    account_id: income,
                    branch_id: card.issue_branch_id,
                    credit: balance.toFixed(4),
                    description: 'Gift card expired',
                  },
                ],
              },
              null,
            );

            entryId = entry.id;
            moved = balance;
          }

          await trx('loy_gift_cards')
            .withSchema(APP)
            .where({ id: card.id })
            .update({
              status: 'expired',
              balance: moved.gt(0) ? '0' : card.balance,
              updated_at: trx.fn.now(),
            });
          await this.appendTx(trx, {
            cardId: card.id,
            type: 'expire',
            amount: moved.negated(),
            balanceAfter: moved.gt(0) ? new Decimal(0) : balance,
            fundingBranchId: card.issue_branch_id,
            key: `expire:${card.id}`,
            entryId,
            reason: moved.gt(0)
              ? 'Expired — balance recognised as income'
              : 'Expired',
            userId: null,
          });
        });
        done += 1;
      } catch {
        /* a card whose posting fails is retried at the next tick */
      }
    }

    return done;
  }
}
