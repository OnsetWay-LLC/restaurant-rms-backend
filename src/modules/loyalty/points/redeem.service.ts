import {
  ConflictException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import * as argon2 from 'argon2';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import type { MappingKey } from '../../accounting/accounting.constants';
import { settlementKey } from '../accounting/loyalty-accounting.service';
import {
  allocateFifo,
  mergeParts,
  pointsToValue,
  redeemPointsCeiling,
  splitByPoints,
} from '../common/loyalty-math';
import { newId, writeEvent } from '../common/loyalty-util';
import { PointsLedgerService } from '../ledger/points-ledger.service';
import { LOYALTY_APP as APP } from '../loyalty.types';
import type {
  AccountingMethod,
  AmountPart,
  CustomerLite,
  LotPart,
  LotRow,
  LoyaltySettings,
  TxRow,
} from '../loyalty.types';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';

export interface RedeemInput {
  customerId: string;
  points: number;
  orderId: string;
  branchId: string;
  userId: string;
  idempotencyKey: string;
  deviceId?: string | null;
  /* the POS payment row, when it exists (needed to restore on refund) */
  paymentId?: string | null;
  /* net of the bill after discounts, before tax (BR-LOY-02); estimated from the order when omitted */
  eligibleAmount?: string | null;
  /* what is still unpaid on the bill */
  billRemaining?: string | null;
  /* false when a non-stackable offer is on the bill */
  offersStackable?: boolean;
  pin?: string | null;
  phoneLast4?: string | null;
}

export interface PreviewInput {
  customerId: string;
  branchId: string;
  orderId?: string | null;
  eligibleAmount?: string | null;
  billRemaining?: string | null;
  requestedPoints?: number | null;
  offersStackable?: boolean;
}

export interface SpendResult {
  tx_id: string;
  points: number;
  value: string;
  lots: LotPart[];
  /* the amount to debit in the book of each branch whose lots were used */
  parts: AmountPart[];
  settlement_key: MappingKey;
  accounting_method: AccountingMethod;
  balance_after: number;
  duplicate: boolean;
}

export interface RestoreResult {
  tx_id: string | null;
  restored_points: number;
  forfeited_points: number;
  restored_value: string;
  forfeited_value: string;
  restored_parts: AmountPart[];
  /* points whose lot had expired meanwhile: they stay expired */
  forfeited_parts: AmountPart[];
  settlement_key: MappingKey;
  duplicate: boolean;
}

export interface Reason {
  code: string;
  message: string;
}

export interface ConsumptionRow {
  id: string;
  lot_id: string;
  points: number;
  restored_points: number;
  forfeited_points: number;
  lot_branch_id: string;
  unit_value: string;
  expires_at: Date;
  expired_at: Date | null;
}

const MAX_WRONG_ATTEMPTS = 3;

/*
 * LOY — redeeming points: the identity check, the limits and the FIFO
 * consumption; and giving the points back when the invoice is refunded
 * (restored to the ORIGINAL lots, with their original expiry).
 */
@Injectable()
export class RedeemService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly ledger: PointsLedgerService,
    private readonly settings: LoyaltySettingsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ----------------------------- limits ----------------------------- */

  private async orderNetEstimate(
    db: Knex | Knex.Transaction,
    orderId: string,
  ): Promise<Decimal> {
    const result = await db.raw<{ rows: { net: string | null }[] }>(
      `SELECT sum(quantity * (unit_price + modifiers_total) - discount_amount)::text AS net
         FROM ${APP}.pos_order_lines WHERE order_id = ? AND status = 'active'`,
      [orderId],
    );

    return new Decimal(result.rows[0]?.net ?? 0);
  }

  private async crossBranchUsedToday(
    db: Knex | Knex.Transaction,
    customerId: string,
  ): Promise<number> {
    const result = await db.raw<{ rows: { used: number }[] }>(
      `SELECT COALESCE(SUM(c.points - c.restored_points - c.forfeited_points), 0)::int AS used
         FROM ${APP}.loy_lot_consumptions c
         JOIN ${APP}.loy_point_transactions t ON t.id = c.tx_id
         JOIN ${APP}.loy_point_lots l ON l.id = c.lot_id
        WHERE t.customer_id = ? AND t.tx_type = 'redeem' AND c.kind = 'redeem'
          AND l.branch_id <> c.branch_id AND t.created_at::date = now()::date`,
      [customerId],
    );

    return result.rows[0].used;
  }

  private async usableLots(
    db: Knex | Knex.Transaction,
    customerId: string,
  ): Promise<LotRow[]> {
    return db('loy_point_lots')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .andWhere('points_remaining', '>', 0)
      .whereNull('expired_at')
      .andWhere('expires_at', '>', db.fn.now())
      .orderBy('expires_at', 'asc')
      .orderBy('earned_at', 'asc')
      .orderBy('id', 'asc')
      .select<LotRow[]>('*');
  }

  /*
   * What the customer may redeem on this bill. Works without locking (the
   * till shows it before the payment); redeemPoints checks again.
   */
  async previewRedemption(input: PreviewInput) {
    const db = this.db();
    const settings = await this.settings.current(db);
    const customer = await db('crm_customers')
      .withSchema(APP)
      .where({ id: input.customerId })
      .select<CustomerLite[]>(
        'id',
        'name',
        'phone',
        'anonymized_at',
        'merged_into',
        'is_blacklisted',
        'loyalty_enrolled',
      )
      .first();
    const reasons: Reason[] = [];

    if (!customer) {
      return this.previewDenied(settings, [
        { code: 'CRM_CUSTOMER_NOT_FOUND', message: 'Customer was not found.' },
      ]);
    }

    if (customer.anonymized_at || customer.merged_into) {
      reasons.push({
        code: 'CRM_CUSTOMER_INACTIVE',
        message: 'This customer file is anonymized or merged.',
      });
    }

    if (!customer.loyalty_enrolled) {
      reasons.push({
        code: 'LOY_NOT_ENROLLED',
        message: 'The customer is not enrolled in the loyalty program.',
      });
    }

    if (customer.is_blacklisted) {
      reasons.push({
        code: 'LOY_CUSTOMER_BLOCKED',
        message: 'This customer cannot redeem points.',
      });
    }

    if (!(await this.settings.isBranchEnabled(db, input.branchId))) {
      reasons.push({
        code: 'LOY_BRANCH_DISABLED',
        message: 'The loyalty program is not enabled for this branch.',
      });
    }

    if (input.offersStackable === false) {
      reasons.push({
        code: 'LOY_OFFER_NOT_STACKABLE',
        message: 'An offer on this bill cannot be combined with points.',
      });
    }

    const balance = await this.ledger.getBalance(db, input.customerId);

    if (balance < 0) {
      reasons.push({
        code: 'LOY_NEGATIVE_BALANCE',
        message: 'The balance is negative after a refund; earn points first.',
      });
    }

    const lots = await this.usableLots(db, input.customerId);
    const used = await this.crossBranchUsedToday(db, input.customerId);
    const perBranch = settings.balance_scope === 'per_branch';
    const usable = allocateFifo(lots, Number.MAX_SAFE_INTEGER, {
      onlyBranchId: perBranch ? input.branchId : null,
      homeBranchId: perBranch ? null : input.branchId,
      crossBranchLeft: perBranch
        ? null
        : Math.max(0, settings.daily_cross_branch_cap - used),
    });
    const eligible = input.eligibleAmount
      ? new Decimal(input.eligibleAmount)
      : input.orderId
        ? await this.orderNetEstimate(db, input.orderId)
        : new Decimal(0);
    const ceiling = redeemPointsCeiling({
      eligibleAmount: eligible,
      maxPct: new Decimal(settings.max_redeem_pct),
      billRemaining: input.billRemaining
        ? new Decimal(input.billRemaining)
        : null,
      pointsPerUnit: settings.points_per_unit,
      multiple: settings.redeem_multiple,
    });
    const maxPoints = Math.max(0, Math.min(ceiling, usable.total));
    const floor =
      settings.redeem_multiple > 1
        ? Math.floor(maxPoints / settings.redeem_multiple) *
          settings.redeem_multiple
        : maxPoints;

    if (floor < settings.min_redeem_points && reasons.length === 0) {
      reasons.push({
        code: 'REDEEM_BELOW_MINIMUM',
        message: `At least ${settings.min_redeem_points} points can be redeemed at a time; this bill allows ${floor}.`,
      });
    }

    const requested = input.requestedPoints ?? null;
    const applied = requested === null ? floor : Math.min(requested, floor);

    return {
      allowed: reasons.length === 0 && floor >= settings.min_redeem_points,
      reasons,
      balance,
      usable_points: usable.total,
      min_redeem_points: settings.min_redeem_points,
      redeem_multiple: settings.redeem_multiple,
      max_redeem_pct: settings.max_redeem_pct,
      points_per_unit: settings.points_per_unit,
      eligible_amount: eligible.toFixed(3),
      max_points: floor,
      max_value: pointsToValue(floor, settings.points_per_unit).toFixed(3),
      requested_points: requested,
      applicable_points: applied,
      applicable_value: pointsToValue(
        applied,
        settings.points_per_unit,
      ).toFixed(3),
      cross_branch_left: perBranch
        ? null
        : Math.max(0, settings.daily_cross_branch_cap - used),
      accounting_method: settings.accounting_method,
    };
  }

  private previewDenied(settings: LoyaltySettings, reasons: Reason[]) {
    return {
      allowed: false,
      reasons,
      balance: 0,
      usable_points: 0,
      min_redeem_points: settings.min_redeem_points,
      redeem_multiple: settings.redeem_multiple,
      max_redeem_pct: settings.max_redeem_pct,
      points_per_unit: settings.points_per_unit,
      eligible_amount: '0.000',
      max_points: 0,
      max_value: '0.000',
      requested_points: null,
      applicable_points: 0,
      applicable_value: '0.000',
      cross_branch_left: null,
      accounting_method: settings.accounting_method,
    };
  }

  /* ---------------------------- identity ---------------------------- */

  /*
   * Last 4 digits of the phone or the customer PIN. Wrong answers are
   * written on their own connection (they must survive the rollback of the
   * refused payment); 3 wrong ones block redemption on that order.
   */
  async verifyIdentity(
    customer: CustomerLite,
    orderId: string,
    branchId: string,
    userId: string,
    pin: string | null | undefined,
    phoneLast4: string | null | undefined,
  ): Promise<void> {
    const failures = await this.db()('loy_redeem_attempts')
      .withSchema(APP)
      .where({ customer_id: customer.id, order_id: orderId, success: false })
      .count<{ count: string }[]>('id as count')
      .first();

    if (Number(failures?.count ?? 0) >= MAX_WRONG_ATTEMPTS) {
      throw new UnprocessableEntityException({
        code: 'LOY_ORDER_BLOCKED',
        message:
          'Too many wrong identity checks: redemption is blocked on this order.',
      });
    }

    let method: 'pin' | 'phone_last4';
    let ok = false;

    if (pin) {
      method = 'pin';

      const stored = await this.db()('loy_pins')
        .withSchema(APP)
        .where({ customer_id: customer.id })
        .select<{ pin_hash: string }[]>('pin_hash')
        .first();

      if (stored) {
        try {
          ok = await argon2.verify(stored.pin_hash, pin);
        } catch {
          ok = false;
        }
      }
    } else if (phoneLast4) {
      method = 'phone_last4';

      const digits = customer.phone.replace(/\D/g, '');

      ok = digits.length >= 4 && digits.slice(-4) === phoneLast4;
    } else {
      throw new UnprocessableEntityException({
        code: 'LOY_IDENTITY_REQUIRED',
        message:
          'Ask the customer for the last 4 digits of the phone or the PIN.',
      });
    }

    if (ok) return;

    await this.db()('loy_redeem_attempts').withSchema(APP).insert({
      customer_id: customer.id,
      order_id: orderId,
      branch_id: branchId,
      success: false,
      method,
      created_by: userId,
    });
    await writeEvent(this.db(), {
      type: 'wrong_pin',
      severity: 'warning',
      customerId: customer.id,
      branchId,
      payload: {
        order_id: orderId,
        method,
        failures: Number(failures?.count ?? 0) + 1,
      },
    });

    throw new UnprocessableEntityException({
      code: 'LOY_IDENTITY_FAILED',
      message: 'The identity check failed.',
      attempts_left: Math.max(
        0,
        MAX_WRONG_ATTEMPTS - Number(failures?.count ?? 0) - 1,
      ),
    });
  }

  /* ----------------------------- spend ------------------------------ */

  private async resultFromTx(
    trx: Knex.Transaction,
    tx: TxRow,
    duplicate: boolean,
  ): Promise<SpendResult> {
    const settings = await this.settings.current(trx);
    const rows = await trx('loy_lot_consumptions as c')
      .withSchema(APP)
      .join('loy_point_lots as l', 'l.id', 'c.lot_id')
      .where('c.tx_id', tx.id)
      .select<{ lot_id: string; points: number; branch_id: string }[]>(
        'c.lot_id',
        'c.points',
        'l.branch_id',
      );
    const value = new Decimal(tx.value_amount).abs();
    const split = splitByPoints(
      value,
      rows.map((row) => ({ key: row.lot_id, points: row.points })),
    );

    return {
      tx_id: tx.id,
      points: -tx.points,
      value: value.toFixed(4),
      lots: rows.map((row, index) => ({
        lot_id: row.lot_id,
        branch_id: row.branch_id,
        points: row.points,
        amount: split[index].amount,
      })),
      parts: this.partsOf(
        rows.map((row, index) => ({
          key: row.branch_id,
          amount: split[index].amount,
        })),
      ),
      settlement_key: settlementKey(settings.accounting_method),
      accounting_method: settings.accounting_method,
      balance_after: tx.balance_after,
      duplicate,
    };
  }

  private partsOf(parts: { key: string; amount: string }[]): AmountPart[] {
    return mergeParts(parts).map((part) => ({
      branch_id: part.key,
      amount: part.amount,
    }));
  }

  /*
   * Takes `points` off the customer's lots, first-expiring first. Shared by
   * payments and rewards; the caller has checked the business limits.
   */
  async spend(
    trx: Knex.Transaction,
    input: {
      customer: CustomerLite;
      branchId: string;
      points: number;
      userId: string;
      deviceId?: string | null;
      orderId?: string | null;
      paymentId?: string | null;
      idempotencyKey: string;
      reason: string;
      settings: LoyaltySettings;
      meta?: unknown;
    },
  ): Promise<SpendResult> {
    const perBranch = input.settings.balance_scope === 'per_branch';
    const lots = await this.ledger.lockedLots(trx, input.customer.id, true);
    const used = await this.crossBranchUsedToday(trx, input.customer.id);
    const allocation = allocateFifo(lots, input.points, {
      onlyBranchId: perBranch ? input.branchId : null,
      homeBranchId: perBranch ? null : input.branchId,
      crossBranchLeft: perBranch
        ? null
        : Math.max(0, input.settings.daily_cross_branch_cap - used),
    });

    if (allocation.total < input.points) {
      throw new UnprocessableEntityException({
        code: 'LOY_INSUFFICIENT_POINTS',
        message: 'The customer does not have enough usable points here.',
        usable_points: allocation.total,
        requested_points: input.points,
      });
    }

    const value = pointsToValue(input.points, input.settings.points_per_unit);
    const txId = newId();
    const tx = await this.ledger.insertTx(trx, {
      id: txId,
      customer_id: input.customer.id,
      branch_id: input.branchId,
      device_id: input.deviceId,
      tx_type: 'redeem',
      points: -input.points,
      value_amount: value.negated().toFixed(4),
      order_id: input.orderId,
      payment_id: input.paymentId,
      idempotency_key: input.idempotencyKey,
      reason: input.reason,
      meta: input.meta,
      user_id: input.userId,
    });

    await this.ledger.applyAllocations(
      trx,
      lots,
      allocation.allocations,
      'redeem',
      tx.id,
      input.branchId,
    );

    const recent = await trx('loy_point_transactions')
      .withSchema(APP)
      .where({ customer_id: input.customer.id, tx_type: 'redeem' })
      .andWhere('branch_id', '<>', input.branchId)
      .andWhere('created_at', '>', trx.raw(`now() - interval '10 minutes'`))
      .select<{ id: string }[]>('id')
      .first();

    if (recent) {
      await writeEvent(trx, {
        type: 'duplicate_usage',
        severity: 'warning',
        customerId: input.customer.id,
        branchId: input.branchId,
        payload: { tx_id: tx.id, other_tx_id: recent.id },
      });
    }

    return this.resultFromTx(trx, tx, false);
  }

  /*
   * The 9th POS payment method. Call it inside the payment's transaction;
   * the sale entry then debits `settlement_key` in each of `parts`' books.
   */
  async redeemPoints(
    trx: Knex.Transaction,
    input: RedeemInput,
  ): Promise<SpendResult> {
    const again = await this.ledger.findByKey(trx, input.idempotencyKey);

    if (again) {
      if (
        again.customer_id !== input.customerId ||
        again.tx_type !== 'redeem' ||
        -again.points !== input.points
      ) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'This Idempotency-Key was used for a different operation.',
        });
      }

      return this.resultFromTx(trx, again, true);
    }

    if (!Number.isInteger(input.points) || input.points <= 0) {
      throw new UnprocessableEntityException({
        code: 'LOY_POINTS_INVALID',
        message: 'Points must be a positive whole number.',
      });
    }

    const customer = await this.ledger.lockCustomer(trx, input.customerId);

    this.ledger.assertUsable(customer);

    if (customer.is_blacklisted) {
      throw new UnprocessableEntityException({
        code: 'LOY_CUSTOMER_BLOCKED',
        message: 'This customer cannot redeem points.',
      });
    }

    if (!(await this.settings.isBranchEnabled(trx, input.branchId))) {
      throw new UnprocessableEntityException({
        code: 'LOY_BRANCH_DISABLED',
        message: 'The loyalty program is not enabled for this branch.',
      });
    }

    if (input.offersStackable === false) {
      throw new UnprocessableEntityException({
        code: 'LOY_OFFER_NOT_STACKABLE',
        message: 'An offer on this bill cannot be combined with points.',
      });
    }

    if ((await this.ledger.getBalance(trx, customer.id)) < 0) {
      throw new UnprocessableEntityException({
        code: 'LOY_NEGATIVE_BALANCE',
        message: 'The balance is negative after a refund; earn points first.',
      });
    }

    const settings = await this.settings.current(trx);

    if (input.points < settings.min_redeem_points) {
      throw new UnprocessableEntityException({
        code: 'REDEEM_BELOW_MINIMUM',
        message: `The minimum redemption is ${settings.min_redeem_points} points.`,
        min_redeem_points: settings.min_redeem_points,
      });
    }

    if (
      settings.redeem_multiple > 1 &&
      input.points % settings.redeem_multiple !== 0
    ) {
      throw new UnprocessableEntityException({
        code: 'REDEEM_NOT_MULTIPLE',
        message: `Points must be a multiple of ${settings.redeem_multiple}.`,
        redeem_multiple: settings.redeem_multiple,
      });
    }

    const eligible = input.eligibleAmount
      ? new Decimal(input.eligibleAmount)
      : await this.orderNetEstimate(trx, input.orderId);
    const ceiling = redeemPointsCeiling({
      eligibleAmount: eligible,
      maxPct: new Decimal(settings.max_redeem_pct),
      billRemaining: input.billRemaining
        ? new Decimal(input.billRemaining)
        : null,
      pointsPerUnit: settings.points_per_unit,
      multiple: settings.redeem_multiple,
    });

    if (input.points > ceiling) {
      throw new UnprocessableEntityException({
        code: 'REDEEM_ABOVE_LIMIT',
        message: `At most ${settings.max_redeem_pct}% of the bill can be paid with points.`,
        max_points: ceiling,
        max_redeem_pct: settings.max_redeem_pct,
      });
    }

    await this.verifyIdentity(
      customer,
      input.orderId,
      input.branchId,
      input.userId,
      input.pin,
      input.phoneLast4,
    );

    return this.spend(trx, {
      customer,
      branchId: input.branchId,
      points: input.points,
      userId: input.userId,
      deviceId: input.deviceId,
      orderId: input.orderId,
      paymentId: input.paymentId,
      idempotencyKey: input.idempotencyKey,
      reason: 'Paid with points',
      settings,
      meta: { eligible_amount: eligible.toFixed(3), max_points: ceiling },
    });
  }

  /* --------------------------- restore ------------------------------ */

  /*
   * A refund of an invoice paid with points: the points go back to the
   * ORIGINAL lots (same expiry). A lot that has expired meanwhile stays
   * expired — those points are forfeited. `ratio` < 1 for a partial refund.
   * Give either the POS payment id or the ledger row of the redemption.
   */
  async restoreRedemption(
    trx: Knex.Transaction,
    input: {
      paymentId?: string | null;
      redeemTxId?: string | null;
      ratio?: string | null;
      refundId?: string | null;
      userId: string;
      reason?: string | null;
      idempotencyKey?: string | null;
    },
  ): Promise<RestoreResult> {
    if (!input.redeemTxId && !input.paymentId) {
      throw new UnprocessableEntityException({
        code: 'LOY_RESTORE_REFERENCE_REQUIRED',
        message: 'Give the payment id or the redemption id to restore.',
      });
    }

    const redeem = await trx('loy_point_transactions')
      .withSchema(APP)
      .where({ tx_type: 'redeem' })
      .andWhere((builder) => {
        if (input.redeemTxId) void builder.where('id', input.redeemTxId);
        else void builder.where('payment_id', input.paymentId as string);
      })
      .select<TxRow[]>('*')
      .first();
    const settings = await this.settings.current(trx);
    const empty: RestoreResult = {
      tx_id: null,
      restored_points: 0,
      forfeited_points: 0,
      restored_value: '0.0000',
      forfeited_value: '0.0000',
      restored_parts: [],
      forfeited_parts: [],
      settlement_key: settlementKey(settings.accounting_method),
      duplicate: false,
    };

    if (!redeem) return empty;

    const key =
      input.idempotencyKey ?? `restore:${input.refundId ?? redeem.id}`;
    const done = await this.ledger.findByKey(trx, key);

    if (done)
      return {
        ...empty,
        tx_id: done.id,
        restored_points: done.points,
        duplicate: true,
      };

    await this.ledger.lockCustomer(trx, redeem.customer_id);

    const consumptions = await trx('loy_lot_consumptions as c')
      .withSchema(APP)
      .join('loy_point_lots as l', 'l.id', 'c.lot_id')
      .where('c.tx_id', redeem.id)
      .forUpdate()
      .select<ConsumptionRow[]>(
        'c.id',
        'c.lot_id',
        'c.points',
        'c.restored_points',
        'c.forfeited_points',
        'l.branch_id as lot_branch_id',
        'l.unit_value',
        'l.expires_at',
        'l.expired_at',
      );
    const ratio = Decimal.min(1, new Decimal(input.ratio ?? 1));
    const now = new Date();
    const restoredParts: { key: string; points: number }[] = [];
    const forfeitedParts: { key: string; points: number }[] = [];
    let restored = 0;
    let forfeited = 0;

    for (const row of consumptions) {
      const open = row.points - row.restored_points - row.forfeited_points;

      if (open <= 0) continue;

      const give = ratio.gte(1)
        ? open
        : Math.min(
            open,
            new Decimal(open)
              .mul(ratio)
              .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
              .toNumber(),
          );

      if (give <= 0) continue;

      const alive = row.expired_at === null && new Date(row.expires_at) > now;

      if (alive) {
        const lot = await trx('loy_point_lots')
          .withSchema(APP)
          .where({ id: row.lot_id })
          .forUpdate()
          .select<{ points_remaining: number }[]>('points_remaining')
          .first();

        await trx('loy_point_lots')
          .withSchema(APP)
          .where({ id: row.lot_id })
          .update({ points_remaining: (lot?.points_remaining ?? 0) + give });
        await trx('loy_lot_consumptions')
          .withSchema(APP)
          .where({ id: row.id })
          .update({ restored_points: row.restored_points + give });
        restored += give;
        restoredParts.push({ key: row.lot_branch_id, points: give });
      } else {
        await trx('loy_lot_consumptions')
          .withSchema(APP)
          .where({ id: row.id })
          .update({ forfeited_points: row.forfeited_points + give });
        forfeited += give;
        forfeitedParts.push({ key: row.lot_branch_id, points: give });
      }
    }

    const valuePerPoint = new Decimal(redeem.value_amount)
      .abs()
      .div(-redeem.points);
    const restoredValue = valuePerPoint
      .mul(restored)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const forfeitedValue = valuePerPoint
      .mul(forfeited)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const toParts = (
      value: Decimal,
      parts: { key: string; points: number }[],
    ): AmountPart[] =>
      parts.length === 0 ? [] : this.partsOf(splitByPoints(value, parts));
    let txId: string | null = null;

    if (restored > 0) {
      const tx = await this.ledger.insertTx(trx, {
        customer_id: redeem.customer_id,
        branch_id: redeem.branch_id,
        tx_type: 'restore',
        points: restored,
        value_amount: restoredValue.toFixed(4),
        order_id: redeem.order_id,
        payment_id: redeem.payment_id,
        refund_id: input.refundId,
        reverses_tx_id: redeem.id,
        idempotency_key: key,
        reason: input.reason ?? 'Refund of an invoice paid with points',
        meta: { forfeited_points: forfeited, ratio: ratio.toFixed(4) },
        user_id: input.userId,
      });

      txId = tx.id;
    }

    return {
      tx_id: txId,
      restored_points: restored,
      forfeited_points: forfeited,
      restored_value: restoredValue.toFixed(4),
      forfeited_value: forfeitedValue.toFixed(4),
      restored_parts: toParts(restoredValue, restoredParts),
      forfeited_parts: toParts(forfeitedValue, forfeitedParts),
      settlement_key: settlementKey(settings.accounting_method),
      duplicate: false,
    };
  }
}
