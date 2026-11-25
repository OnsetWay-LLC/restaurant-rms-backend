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
import { can, writeAudit } from '../common/loyalty-util';
import type {
  AdjustPointsDto,
  EnrollDto,
  ExtendLotDto,
  GrantTierDto,
  SetPinDto,
  TransactionsQueryDto,
} from '../dto/loyalty.dto';
import { PointsEngineService } from '../ledger/points-engine.service';
import { PointsLedgerService } from '../ledger/points-ledger.service';
import { LOYALTY_APP as APP } from '../loyalty.types';
import type { LotRow, TxRow } from '../loyalty.types';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';

import { BonusService } from './bonus.service';
import { TierService } from './tier.service';

export interface AdjustmentRow {
  id: string;
  customer_id: string;
  branch_id: string;
  points: number;
  reason: string;
  status: 'pending' | 'applied' | 'rejected';
  idempotency_key: string;
  requested_by: string;
  requested_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  tx_id: string | null;
}

export interface CustomerProfile {
  id: string;
  name: string;
  phone: string;
  loyalty_enrolled: boolean;
  loyalty_enrolled_at: Date | null;
  loyalty_consent_channel: string | null;
  anonymized_at: Date | null;
  merged_into: string | null;
}

/*
 * LOY — the customer's loyalty file: enrollment, summary (role-aware),
 * ledger view, manual adjustments with the manager cap, lot expiry
 * extension, the redemption PIN, recompute, and the owner's tier grants.
 */
@Injectable()
export class AccountService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly ledger: PointsLedgerService,
    private readonly engine: PointsEngineService,
    private readonly settings: LoyaltySettingsService,
    private readonly tiers: TierService,
    private readonly bonus: BonusService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private async profile(
    db: Knex | Knex.Transaction,
    customerId: string,
  ): Promise<CustomerProfile> {
    const row = await db('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .select<CustomerProfile[]>(
        'id',
        'name',
        'phone',
        'loyalty_enrolled',
        'loyalty_enrolled_at',
        'loyalty_consent_channel',
        'anonymized_at',
        'merged_into',
      )
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'Customer was not found.',
      });
    }

    return row;
  }

  /* ---------------------------- enrollment -------------------------- */

  async enroll(
    customerId: string,
    dto: EnrollDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    if (dto.branch_id) assertBranchInScope(scope, dto.branch_id);

    if (dto.consent !== true) {
      throw new UnprocessableEntityException({
        code: 'LOY_CONSENT_REQUIRED',
        message: 'The customer must agree to join the program (BR-LOY-24).',
      });
    }

    let bonusPoints = 0;

    await this.db().transaction(async (trx) => {
      const customer = await this.ledger.lockCustomer(trx, customerId);

      if (customer.anonymized_at || customer.merged_into) {
        throw new ConflictException({
          code: 'CRM_CUSTOMER_INACTIVE',
          message: 'This customer file is anonymized or merged.',
        });
      }

      if (customer.loyalty_enrolled) return;

      await trx('crm_customers')
        .withSchema(APP)
        .where({ id: customerId })
        .update({
          loyalty_enrolled: true,
          loyalty_enrolled_at: trx.fn.now(),
          loyalty_enrolled_by: user.claims.sub,
          loyalty_consent_channel: dto.channel ?? 'pos',
          loyalty_unenrolled_at: null,
        });
      await writeAudit(trx, {
        entityType: 'loy_enrollment',
        entityId: customerId,
        eventType: 'enrolled',
        after: { channel: dto.channel ?? 'pos', consent: true },
        actorUserId: user.claims.sub,
      });

      if (
        dto.branch_id &&
        (await this.settings.isBranchEnabled(trx, dto.branch_id))
      ) {
        const granted = await this.bonus.grantProfileCompletion(
          trx,
          customerId,
          dto.branch_id,
          user.claims.sub,
        );

        bonusPoints = granted?.points ?? 0;
      }
    });

    return {
      ...(await this.summary(customerId, true)),
      bonus_points: bonusPoints,
    };
  }

  async unenroll(
    customerId: string,
    reason: string,
    user: AuthenticatedUserContext,
  ) {
    await this.db().transaction(async (trx) => {
      const customer = await this.ledger.lockCustomer(trx, customerId);

      if (!customer.loyalty_enrolled) return;

      /* the ledger stays; the customer only stops earning and redeeming */
      await trx('crm_customers')
        .withSchema(APP)
        .where({ id: customerId })
        .update({
          loyalty_enrolled: false,
          loyalty_unenrolled_at: trx.fn.now(),
        });
      await writeAudit(trx, {
        entityType: 'loy_enrollment',
        entityId: customerId,
        eventType: 'unenrolled',
        after: { reason },
        actorUserId: user.claims.sub,
      });
    });

    return this.summary(customerId, true);
  }

  /* ----------------------------- summary ---------------------------- */

  /*
   * `full` = the till view (balance, expiry, progress); the waiter gets the
   * tier only.
   */
  async summary(customerId: string, full: boolean) {
    const db = this.db();
    const profile = await this.profile(db, customerId);
    const tier = await this.tiers.getEffectiveTier(db, customerId);
    const base = {
      customer_id: customerId,
      name: profile.name,
      enrolled: profile.loyalty_enrolled,
      enrolled_at: profile.loyalty_enrolled_at,
      tier: tier
        ? {
            tier_id: tier.tier_id,
            tier_code: tier.tier_code,
            name: tier.name,
            source: tier.source,
            valid_until: tier.valid_until,
          }
        : null,
    };

    if (!full) return base;

    const settings = await this.settings.current(db);
    const balance = await this.ledger.getBalance(db, customerId);
    const usable = await db('loy_point_lots')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .andWhere('points_remaining', '>', 0)
      .whereNull('expired_at')
      .andWhere('expires_at', '>', db.fn.now())
      .select<{ points: string | null; next_expiry: Date | null }[]>(
        db.raw('SUM(points_remaining)::text AS points'),
        db.raw('MIN(expires_at) AS next_expiry'),
      )
      .first();
    const soon = await db('loy_point_lots')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .andWhere('points_remaining', '>', 0)
      .whereNull('expired_at')
      .andWhere('expires_at', '>', db.fn.now())
      .andWhere(
        'expires_at',
        '<=',
        db.raw(`now() + make_interval(days => ?)`, [settings.reminder_days]),
      )
      .select<{ points: string | null }[]>(
        db.raw('SUM(points_remaining)::text AS points'),
      )
      .first();
    const totals = await db('loy_point_transactions')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .groupBy('tx_type')
      .select<{ tx_type: string; points: string }[]>(
        'tx_type',
        db.raw('SUM(points)::text AS points'),
      );
    const pin = await db('loy_pins')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .select<{ customer_id: string }[]>('customer_id')
      .first();
    const progress = await this.tiers.progress(customerId);
    const sum = (type: string): number =>
      Number(totals.find((row) => row.tx_type === type)?.points ?? 0);

    return {
      ...base,
      balance,
      negative: balance < 0,
      available: Number(usable?.points ?? 0),
      next_expiry_at: usable?.next_expiry ?? null,
      expiring_soon: {
        within_days: settings.reminder_days,
        points: Number(soon?.points ?? 0),
      },
      value: new Decimal(Math.max(0, balance))
        .div(settings.points_per_unit)
        .toDecimalPlaces(3, Decimal.ROUND_HALF_UP)
        .toFixed(3),
      lifetime: {
        earned: sum('earn') + sum('bonus'),
        redeemed: -sum('redeem') - sum('restore'),
        expired: -sum('expire'),
      },
      has_pin: pin !== undefined,
      to_next_tier: progress.next,
      earn_multiplier: tier?.earn_multiplier ?? '1.000',
      can_redeem_now:
        balance >= 0 &&
        Number(usable?.points ?? 0) >= settings.min_redeem_points,
    };
  }

  async lots(customerId: string) {
    await this.profile(this.db(), customerId);

    return this.db()('loy_point_lots')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .andWhere((builder) => {
        void builder
          .where('points_remaining', '>', 0)
          .orWhereNotNull('expired_at');
      })
      .orderBy('expires_at', 'asc')
      .select<LotRow[]>('*');
  }

  async transactions(customerId: string, query: TransactionsQueryDto) {
    await this.profile(this.db(), customerId);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const base = this.db()('loy_point_transactions')
      .withSchema(APP)
      .where({ customer_id: customerId });

    if (query.type) void base.andWhere('tx_type', query.type);
    if (query.from) void base.andWhere('created_at', '>=', query.from);
    if (query.to) void base.andWhere('created_at', '<', query.to);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('id as count');
    const items = await base
      .clone()
      .select<TxRow[]>('*')
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  /* ---------------------------- adjustments ------------------------- */

  async adjust(
    customerId: string,
    dto: AdjustPointsDto,
    idempotencyKey: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, dto.branch_id);

    const existing = await this.db()('loy_adjustments')
      .withSchema(APP)
      .where({ idempotency_key: idempotencyKey })
      .select<AdjustmentRow[]>('*')
      .first();

    if (existing) {
      if (
        existing.customer_id !== customerId ||
        existing.points !== dto.points
      ) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'This Idempotency-Key was used for a different operation.',
        });
      }

      return { status: existing.status, adjustment: existing, tx: null };
    }

    return this.db().transaction(async (trx) => {
      const customer = await this.ledger.lockCustomer(trx, customerId);

      this.ledger.assertUsable(customer);

      if (!(await this.settings.isBranchEnabled(trx, dto.branch_id))) {
        throw new UnprocessableEntityException({
          code: 'LOY_BRANCH_DISABLED',
          message: 'The loyalty program is not enabled for this branch.',
        });
      }

      const settings = await this.settings.current(trx);

      /* a negative adjustment cannot take more than the customer has */
      if (dto.points < 0) {
        const balance = await this.ledger.getBalance(trx, customerId);

        if (balance + dto.points < 0) {
          throw new UnprocessableEntityException({
            code: 'LOY_INSUFFICIENT_POINTS',
            message: 'The adjustment would make the balance negative.',
            balance,
          });
        }
      }

      const overCap =
        Math.abs(dto.points) > settings.manager_adjust_cap &&
        !can(user, 'loy.settings');
      const [row] = await trx('loy_adjustments')
        .withSchema(APP)
        .insert({
          customer_id: customerId,
          branch_id: dto.branch_id,
          points: dto.points,
          reason: dto.reason,
          status: overCap ? 'pending' : 'applied',
          idempotency_key: idempotencyKey,
          requested_by: user.claims.sub,
          decided_by: overCap ? null : user.claims.sub,
          decided_at: overCap ? null : trx.fn.now(),
        })
        .returning<AdjustmentRow[]>('*');

      if (overCap) {
        await writeAudit(trx, {
          entityType: 'loy_adjustment',
          entityId: row.id,
          eventType: 'adjustment_pending_approval',
          after: {
            points: dto.points,
            cap: settings.manager_adjust_cap,
            reason: dto.reason,
          },
          actorUserId: user.claims.sub,
        });

        return { status: 'pending' as const, adjustment: row, tx: null };
      }

      const tx = await this.applyAdjustment(trx, row, user.claims.sub);

      return {
        status: 'applied' as const,
        adjustment: { ...row, tx_id: tx.id },
        tx,
      };
    });
  }

  private async applyAdjustment(
    trx: Knex.Transaction,
    row: AdjustmentRow,
    userId: string,
  ): Promise<TxRow> {
    const settings = await this.settings.current(trx);
    let tx: TxRow;

    if (row.points > 0) {
      tx = (
        await this.engine.credit(trx, {
          customer_id: row.customer_id,
          branch_id: row.branch_id,
          points: row.points,
          kind: 'adjust',
          idempotency_key: `adjust:${row.id}`,
          user_id: userId,
          settings,
          reason: row.reason,
          meta: { adjustment_id: row.id },
          recover_debt: false,
        })
      ).tx;
    } else {
      tx = (
        await this.engine.cancel(trx, {
          customer_id: row.customer_id,
          branch_id: row.branch_id,
          points: -row.points,
          kind: 'adjust',
          idempotency_key: `adjust:${row.id}`,
          user_id: userId,
          settings,
          reason: row.reason,
          allow_negative: false,
        })
      ).tx;
    }

    await trx('loy_adjustments')
      .withSchema(APP)
      .where({ id: row.id })
      .update({ tx_id: tx.id });
    await writeAudit(trx, {
      entityType: 'loy_adjustment',
      entityId: row.id,
      eventType: 'adjustment_applied',
      after: { points: row.points, tx_id: tx.id, reason: row.reason },
      actorUserId: userId,
    });

    return tx;
  }

  async listAdjustments(query: {
    status?: string;
    page?: number;
    limit?: number;
  }) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const base = this.db()('loy_adjustments').withSchema(APP);

    if (query.status) void base.where({ status: query.status });

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('id as count');
    const items = await base
      .clone()
      .select<AdjustmentRow[]>('*')
      .orderBy('requested_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  /* the owner decides an adjustment that was above the manager cap */
  async decideAdjustment(
    id: string,
    approve: boolean,
    note: string | undefined,
    user: AuthenticatedUserContext,
  ) {
    return this.db().transaction(async (trx) => {
      const row = await trx('loy_adjustments')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .select<AdjustmentRow[]>('*')
        .first();

      if (!row) {
        throw new NotFoundException({
          code: 'LOY_ADJUSTMENT_NOT_FOUND',
          message: 'Adjustment was not found.',
        });
      }

      if (row.status !== 'pending') {
        throw new ConflictException({
          code: 'LOY_ADJUSTMENT_DECIDED',
          message: 'This adjustment was already decided.',
        });
      }

      if (row.requested_by === user.claims.sub) {
        throw new ForbiddenException({
          code: 'LOY_SELF_APPROVAL',
          message: 'Another person must approve an adjustment.',
        });
      }

      await trx('loy_adjustments')
        .withSchema(APP)
        .where({ id })
        .update({
          status: approve ? 'applied' : 'rejected',
          decided_by: user.claims.sub,
          decided_at: trx.fn.now(),
          decision_note: note ?? null,
        });

      if (!approve) {
        await writeAudit(trx, {
          entityType: 'loy_adjustment',
          entityId: id,
          eventType: 'adjustment_rejected',
          after: { note: note ?? null },
          actorUserId: user.claims.sub,
        });
      } else {
        const customer = await this.ledger.lockCustomer(trx, row.customer_id);

        this.ledger.assertUsable(customer);
        await this.applyAdjustment(trx, row, user.claims.sub);
      }

      return trx('loy_adjustments')
        .withSchema(APP)
        .where({ id })
        .select<AdjustmentRow[]>('*')
        .first();
    });
  }

  /* ------------------------- lot expiry extension -------------------- */

  async extendLot(
    lotId: string,
    dto: ExtendLotDto,
    user: AuthenticatedUserContext,
  ): Promise<LotRow> {
    return this.db().transaction(async (trx) => {
      const lot = await trx('loy_point_lots')
        .withSchema(APP)
        .where({ id: lotId })
        .forUpdate()
        .select<LotRow[]>('*')
        .first();

      if (!lot) {
        throw new NotFoundException({
          code: 'LOY_LOT_NOT_FOUND',
          message: 'Points lot was not found.',
        });
      }

      const newDate = new Date(dto.new_expires_at);

      if (lot.expired_at || lot.points_remaining <= 0) {
        throw new UnprocessableEntityException({
          code: 'LOY_LOT_NOT_EXTENDABLE',
          message:
            'Only a lot that still has points and has not expired can be extended.',
        });
      }

      if (
        Number.isNaN(newDate.getTime()) ||
        newDate <= new Date(lot.expires_at)
      ) {
        throw new UnprocessableEntityException({
          code: 'LOY_EXPIRY_NOT_LATER',
          message: 'The new date must be later than the current expiry.',
          current_expires_at: lot.expires_at,
        });
      }

      const [updated] = await trx('loy_point_lots')
        .withSchema(APP)
        .where({ id: lotId })
        .update({
          expires_at: newDate,
          extended_count: lot.extended_count + 1,
        })
        .returning<LotRow[]>('*');

      await writeAudit(trx, {
        entityType: 'loy_point_lot',
        entityId: lotId,
        eventType: 'lot_expiry_extended',
        before: { expires_at: lot.expires_at },
        after: { expires_at: newDate.toISOString(), reason: dto.reason },
        actorUserId: user.claims.sub,
      });

      return updated;
    });
  }

  /* ------------------------------- PIN ------------------------------- */

  async setPin(
    customerId: string,
    dto: SetPinDto,
    user: AuthenticatedUserContext,
  ): Promise<{ has_pin: true }> {
    await this.db().transaction(async (trx) => {
      const customer = await this.ledger.lockCustomer(trx, customerId);

      this.ledger.assertUsable(customer);

      const stored = await trx('loy_pins')
        .withSchema(APP)
        .where({ customer_id: customerId })
        .select<{ pin_hash: string }[]>('pin_hash')
        .first();

      if (stored && !can(user, 'loy.adjust')) {
        let ok = false;

        if (dto.current_pin) {
          try {
            ok = await argon2.verify(stored.pin_hash, dto.current_pin);
          } catch {
            ok = false;
          }
        }

        if (!ok) {
          throw new ForbiddenException({
            code: 'LOY_PIN_CURRENT_REQUIRED',
            message: 'Give the current PIN, or ask a manager to reset it.',
          });
        }
      }

      const hash = await argon2.hash(dto.pin, { type: argon2.argon2id });

      await trx('loy_pins')
        .withSchema(APP)
        .insert({
          customer_id: customerId,
          pin_hash: hash,
          set_by: user.claims.sub,
        })
        .onConflict('customer_id')
        .merge({
          pin_hash: hash,
          set_by: user.claims.sub,
          updated_at: trx.fn.now(),
        });
      await writeAudit(trx, {
        entityType: 'loy_pin',
        entityId: customerId,
        eventType: stored ? 'pin_changed' : 'pin_set',
        actorUserId: user.claims.sub,
      });
    });

    return { has_pin: true };
  }

  async clearPin(
    customerId: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    await this.db()('loy_pins')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .del();
    await writeAudit(this.db(), {
      entityType: 'loy_pin',
      entityId: customerId,
      eventType: 'pin_cleared',
      actorUserId: user.claims.sub,
    });
  }

  /* ----------------------------- recompute --------------------------- */

  /*
   * The balance is always the sum of the ledger. Compares the ledger with
   * the stored balance and the lots; `fix` rewrites the stored balance.
   */
  async recompute(
    customerId: string,
    fix: boolean,
    user: AuthenticatedUserContext | null,
  ) {
    return this.db().transaction(async (trx) => {
      await this.ledger.lockCustomer(trx, customerId);

      const ledger = await trx('loy_point_transactions')
        .withSchema(APP)
        .where({ customer_id: customerId })
        .select<{ sum: string | null }[]>(trx.raw('SUM(points)::text AS sum'))
        .first();
      const lots = await trx('loy_point_lots')
        .withSchema(APP)
        .where({ customer_id: customerId })
        .whereNull('expired_at')
        .select<{ sum: string | null }[]>(
          trx.raw('SUM(points_remaining)::text AS sum'),
        )
        .first();
      const stored = await this.ledger.getBalance(trx, customerId);
      const fromLedger = Number(ledger?.sum ?? 0);
      const fromLots = Number(lots?.sum ?? 0);
      const balanceOk = stored === fromLedger;
      const lotsOk = fromLots === Math.max(0, fromLedger);
      let fixed = false;

      if (fix && !balanceOk) {
        await trx('loy_balances')
          .withSchema(APP)
          .insert({ customer_id: customerId, balance: fromLedger })
          .onConflict('customer_id')
          .merge({ balance: fromLedger, updated_at: trx.fn.now() });
        await writeAudit(trx, {
          entityType: 'loy_balance',
          entityId: customerId,
          eventType: 'balance_recomputed',
          before: { balance: stored },
          after: { balance: fromLedger },
          actorUserId: user?.claims.sub ?? null,
        });
        fixed = true;
      }

      return {
        customer_id: customerId,
        ledger_balance: fromLedger,
        stored_balance: fixed ? fromLedger : stored,
        lots_balance: fromLots,
        balance_matches_ledger: balanceOk || fixed,
        lots_match_ledger: lotsOk,
        fixed,
      };
    });
  }

  async recomputeAll(fix: boolean, user: AuthenticatedUserContext | null) {
    const ids = await this.db()('loy_point_transactions')
      .withSchema(APP)
      .select<{ customer_id: string }[]>('customer_id')
      .groupBy('customer_id');
    let mismatched = 0;
    let fixed = 0;

    for (const row of ids) {
      const result = await this.recompute(row.customer_id, fix, user);

      if (!result.balance_matches_ledger || !result.lots_match_ledger)
        mismatched += 1;
      if (result.fixed) fixed += 1;
    }

    return { customers_checked: ids.length, mismatched, fixed };
  }

  /* ----------------------------- tier grants ------------------------- */

  async grantTier(
    customerId: string,
    dto: GrantTierDto,
    user: AuthenticatedUserContext,
  ) {
    return this.db().transaction(async (trx) => {
      await this.ledger.lockCustomer(trx, customerId);

      const tier = await trx('crm_vip_tiers')
        .withSchema(APP)
        .where({ id: dto.tier_id, is_active: true })
        .select<{ id: string; tier_code: string }[]>('id', 'tier_code')
        .first();

      if (!tier) {
        throw new NotFoundException({
          code: 'VIP_TIER_NOT_FOUND',
          message: 'Active tier was not found.',
        });
      }

      const until = dto.valid_until ? new Date(dto.valid_until) : null;

      if (until && (Number.isNaN(until.getTime()) || until <= new Date())) {
        throw new UnprocessableEntityException({
          code: 'LOY_GRANT_EXPIRY_INVALID',
          message: 'The expiry of a tier grant must be in the future.',
        });
      }

      const [row] = await trx('loy_tier_grants')
        .withSchema(APP)
        .insert({
          customer_id: customerId,
          tier_id: tier.id,
          reason: dto.reason,
          valid_until: until,
          granted_by: user.claims.sub,
        })
        .returning<{ id: string }[]>('*');

      await writeAudit(trx, {
        entityType: 'loy_tier_grant',
        entityId: row.id,
        eventType: 'tier_granted',
        after: {
          customer_id: customerId,
          tier: tier.tier_code,
          valid_until: until,
          reason: dto.reason,
        },
        actorUserId: user.claims.sub,
      });

      return row;
    });
  }

  async listGrants(customerId: string) {
    return this.db()('loy_tier_grants as g')
      .withSchema(APP)
      .join('crm_vip_tiers as t', 't.id', 'g.tier_id')
      .where('g.customer_id', customerId)
      .orderBy('g.granted_at', 'desc')
      .select(
        'g.id',
        'g.tier_id',
        't.tier_code',
        't.name as tier_name',
        'g.reason',
        'g.valid_until',
        'g.granted_by',
        'g.granted_at',
        'g.revoked_at',
      );
  }

  async revokeGrant(
    grantId: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    const updated = await this.db()('loy_tier_grants')
      .withSchema(APP)
      .where({ id: grantId })
      .whereNull('revoked_at')
      .update({ revoked_at: this.db().fn.now(), revoked_by: user.claims.sub });

    if (updated === 0) {
      throw new NotFoundException({
        code: 'LOY_TIER_GRANT_NOT_FOUND',
        message: 'Open tier grant was not found.',
      });
    }

    await writeAudit(this.db(), {
      entityType: 'loy_tier_grant',
      entityId: grantId,
      eventType: 'tier_grant_revoked',
      actorUserId: user.claims.sub,
    });
  }

  progress(customerId: string) {
    return this.tiers.progress(customerId);
  }
}
