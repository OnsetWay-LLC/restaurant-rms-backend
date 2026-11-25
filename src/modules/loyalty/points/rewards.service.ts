import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { LoyaltyAccountingService } from '../accounting/loyalty-accounting.service';
import { writeAudit } from '../common/loyalty-util';
import type { CreateRewardDto, UpdateRewardDto } from '../dto/loyalty.dto';
import { PointsLedgerService } from '../ledger/points-ledger.service';
import { LOYALTY_APP as APP } from '../loyalty.types';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';

import { RedeemService } from './redeem.service';
import { TierService } from './tier.service';

export interface RewardRow {
  id: string;
  name: string;
  description: string | null;
  points_cost: number;
  reward_type: 'menu_item' | 'discount_amount' | 'discount_percent';
  menu_item_id: string | null;
  discount_value: string | null;
  branch_ids: string[] | null;
  min_tier_id: string | null;
  valid_from: string | null;
  valid_to: string | null;
  is_active: boolean;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface RewardRedemptionRow {
  id: string;
  reward_id: string;
  customer_id: string;
  branch_id: string;
  order_id: string | null;
  points: number;
  status: 'redeemed' | 'cancelled';
  tx_id: string | null;
  restore_tx_id: string | null;
  journal_entry_id: string | null;
  restore_journal_entry_id: string | null;
  idempotency_key: string;
  redeemed_by: string | null;
  created_at: Date;
  cancelled_at: Date | null;
  cancelled_by: string | null;
}

export interface RedeemRewardInput {
  rewardId: string;
  customerId: string;
  branchId: string;
  orderId?: string | null;
  userId: string;
  idempotencyKey: string;
  deviceId?: string | null;
  pin?: string | null;
  phoneLast4?: string | null;
}

/*
 * LOY — the rewards catalog: a free menu item, or a fixed / percent
 * discount, for a number of points. Redeeming a reward spends points the
 * same way as paying with them; the POS then adds the item at price 0 (or
 * applies the discount) using the returned `reward`.
 */
@Injectable()
export class RewardsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly ledger: PointsLedgerService,
    private readonly redeem: RedeemService,
    private readonly settings: LoyaltySettingsService,
    private readonly accounting: LoyaltyAccountingService,
    private readonly tiers: TierService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ CRUD ------------------------------ */

  async list(query: { active?: boolean; page?: number; limit?: number }) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const base = this.db()('loy_rewards').withSchema(APP);

    if (query.active !== undefined)
      void base.where({ is_active: query.active });

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('id as count');
    const items = await base
      .clone()
      .select<RewardRow[]>('*')
      .orderBy('points_cost', 'asc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  async get(id: string): Promise<RewardRow> {
    const row = await this.db()('loy_rewards')
      .withSchema(APP)
      .where({ id })
      .select<RewardRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'LOY_REWARD_NOT_FOUND',
        message: 'Reward was not found.',
      });
    }

    return row;
  }

  private async assertShape(
    db: Knex | Knex.Transaction,
    shape: {
      reward_type: string;
      menu_item_id?: string | null;
      discount_value?: string | number | null;
      min_tier_id?: string | null;
    },
  ): Promise<void> {
    if (shape.reward_type === 'menu_item') {
      if (!shape.menu_item_id) {
        throw new UnprocessableEntityException({
          code: 'LOY_REWARD_ITEM_REQUIRED',
          message: 'A menu-item reward needs menu_item_id.',
        });
      }

      const item = await db('mnu_items')
        .withSchema(APP)
        .where({ id: shape.menu_item_id })
        .select<{ id: string }[]>('id')
        .first();

      if (!item) {
        throw new NotFoundException({
          code: 'MENU_ITEM_NOT_FOUND',
          message: 'Menu item was not found.',
        });
      }
    } else if (
      shape.discount_value === undefined ||
      shape.discount_value === null
    ) {
      throw new UnprocessableEntityException({
        code: 'LOY_REWARD_VALUE_REQUIRED',
        message: 'A discount reward needs discount_value.',
      });
    } else if (
      shape.reward_type === 'discount_percent' &&
      Number(shape.discount_value) > 100
    ) {
      throw new UnprocessableEntityException({
        code: 'LOY_REWARD_PERCENT_INVALID',
        message: 'A percent discount cannot exceed 100.',
      });
    }

    if (shape.min_tier_id) {
      const tier = await db('crm_vip_tiers')
        .withSchema(APP)
        .where({ id: shape.min_tier_id })
        .select<{ id: string }[]>('id')
        .first();

      if (!tier) {
        throw new NotFoundException({
          code: 'VIP_TIER_NOT_FOUND',
          message: 'Tier was not found.',
        });
      }
    }
  }

  async create(
    dto: CreateRewardDto,
    user: AuthenticatedUserContext,
  ): Promise<RewardRow> {
    await this.assertShape(this.db(), dto);

    const [row] = await this.db()('loy_rewards')
      .withSchema(APP)
      .insert({
        name: dto.name,
        description: dto.description ?? null,
        points_cost: dto.points_cost,
        reward_type: dto.reward_type,
        menu_item_id: dto.reward_type === 'menu_item' ? dto.menu_item_id : null,
        discount_value:
          dto.reward_type === 'menu_item' ? null : String(dto.discount_value),
        branch_ids:
          dto.branch_ids && dto.branch_ids.length > 0 ? dto.branch_ids : null,
        min_tier_id: dto.min_tier_id ?? null,
        valid_from: dto.valid_from ?? null,
        valid_to: dto.valid_to ?? null,
        created_by: user.claims.sub,
      })
      .returning<RewardRow[]>('*');

    await writeAudit(this.db(), {
      entityType: 'loy_reward',
      entityId: row.id,
      eventType: 'reward_created',
      after: { name: row.name, points_cost: row.points_cost },
      actorUserId: user.claims.sub,
    });

    return row;
  }

  async update(
    id: string,
    dto: UpdateRewardDto,
    user: AuthenticatedUserContext,
  ): Promise<RewardRow> {
    const before = await this.get(id);
    const merged = {
      reward_type: before.reward_type,
      menu_item_id: dto.menu_item_id ?? before.menu_item_id,
      discount_value: dto.discount_value ?? before.discount_value,
      min_tier_id: dto.min_tier_id ?? before.min_tier_id,
    };

    await this.assertShape(this.db(), merged);

    const patch: Record<string, unknown> = { updated_at: this.db().fn.now() };

    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.description !== undefined) patch.description = dto.description;
    if (dto.points_cost !== undefined) patch.points_cost = dto.points_cost;
    if (dto.menu_item_id !== undefined) patch.menu_item_id = dto.menu_item_id;
    if (dto.discount_value !== undefined)
      patch.discount_value = String(dto.discount_value);
    if (dto.branch_ids !== undefined) {
      patch.branch_ids = dto.branch_ids.length > 0 ? dto.branch_ids : null;
    }
    if (dto.min_tier_id !== undefined) patch.min_tier_id = dto.min_tier_id;
    if (dto.valid_from !== undefined) patch.valid_from = dto.valid_from;
    if (dto.valid_to !== undefined) patch.valid_to = dto.valid_to;
    if (dto.is_active !== undefined) patch.is_active = dto.is_active;

    const [row] = await this.db()('loy_rewards')
      .withSchema(APP)
      .where({ id })
      .update(patch)
      .returning<RewardRow[]>('*');

    await writeAudit(this.db(), {
      entityType: 'loy_reward',
      entityId: id,
      eventType: 'reward_updated',
      before: { points_cost: before.points_cost, is_active: before.is_active },
      after: { points_cost: row.points_cost, is_active: row.is_active },
      actorUserId: user.claims.sub,
    });

    return row;
  }

  /* rewards are archived, never deleted (redemptions point at them) */
  async deactivate(id: string, user: AuthenticatedUserContext): Promise<void> {
    await this.update(id, { is_active: false }, user);
  }

  /* what this customer can pick at this branch right now */
  async available(customerId: string, branchId: string) {
    const db = this.db();
    const tier = await this.tiers.getEffectiveTier(db, customerId);
    const usable = await db('loy_point_lots')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .andWhere('points_remaining', '>', 0)
      .whereNull('expired_at')
      .andWhere('expires_at', '>', db.fn.now())
      .select<{ points: string | null }[]>(
        db.raw('SUM(points_remaining)::text AS points'),
      )
      .first();
    const points = Number(usable?.points ?? 0);
    const rewards = await db('loy_rewards as r')
      .withSchema(APP)
      .leftJoin('crm_vip_tiers as t', 't.id', 'r.min_tier_id')
      .where('r.is_active', true)
      .andWhere((builder) => {
        void builder
          .whereNull('r.valid_from')
          .orWhere('r.valid_from', '<=', db.fn.now());
      })
      .andWhere((builder) => {
        void builder
          .whereNull('r.valid_to')
          .orWhere('r.valid_to', '>=', db.fn.now());
      })
      .andWhere((builder) => {
        void builder
          .whereNull('r.branch_ids')
          .orWhereRaw('? = ANY(r.branch_ids)', [branchId]);
      })
      .orderBy('r.points_cost', 'asc')
      .select<(RewardRow & { tier_priority: number | null })[]>(
        'r.*',
        't.priority as tier_priority',
      );

    return rewards.map(({ tier_priority: tierPriority, ...reward }) => {
      const tierOk =
        tierPriority === null ||
        (tier !== null && tier.priority >= tierPriority);

      return {
        ...reward,
        tier_ok: tierOk,
        affordable: points >= reward.points_cost,
        can_redeem: tierOk && points >= reward.points_cost,
      };
    });
  }

  /* ----------------------------- redeem ----------------------------- */

  async redeemReward(trx: Knex.Transaction, input: RedeemRewardInput) {
    const again = await trx('loy_reward_redemptions')
      .withSchema(APP)
      .where({ idempotency_key: input.idempotencyKey })
      .select<RewardRedemptionRow[]>('*')
      .first();

    if (again) {
      if (
        again.reward_id !== input.rewardId ||
        again.customer_id !== input.customerId
      ) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'This Idempotency-Key was used for a different operation.',
        });
      }

      return {
        redemption: again,
        reward: await this.get(again.reward_id),
        duplicate: true,
      };
    }

    const customer = await this.ledger.lockCustomer(trx, input.customerId);

    this.ledger.assertUsable(customer);

    if (customer.is_blacklisted) {
      throw new UnprocessableEntityException({
        code: 'LOY_CUSTOMER_BLOCKED',
        message: 'This customer cannot redeem points.',
      });
    }

    const reward = await trx('loy_rewards')
      .withSchema(APP)
      .where({ id: input.rewardId })
      .select<RewardRow[]>('*')
      .first();

    if (!reward || !reward.is_active) {
      throw new NotFoundException({
        code: 'LOY_REWARD_NOT_FOUND',
        message: 'Active reward was not found.',
      });
    }

    const today = new Date().toISOString().slice(0, 10);

    if (
      (reward.valid_from && String(reward.valid_from).slice(0, 10) > today) ||
      (reward.valid_to && String(reward.valid_to).slice(0, 10) < today)
    ) {
      throw new UnprocessableEntityException({
        code: 'LOY_REWARD_NOT_VALID_NOW',
        message: 'This reward is outside its validity dates.',
      });
    }

    if (reward.branch_ids && !reward.branch_ids.includes(input.branchId)) {
      throw new UnprocessableEntityException({
        code: 'LOY_REWARD_NOT_IN_BRANCH',
        message: 'This reward is not offered at this branch.',
      });
    }

    if (reward.min_tier_id) {
      const needed = await trx('crm_vip_tiers')
        .withSchema(APP)
        .where({ id: reward.min_tier_id })
        .select<{ priority: number; name: string }[]>('priority', 'name')
        .first();
      const tier = await this.tiers.getEffectiveTier(trx, input.customerId);

      if (needed && (!tier || tier.priority < needed.priority)) {
        throw new UnprocessableEntityException({
          code: 'LOY_REWARD_TIER_TOO_LOW',
          message: `This reward is for the ${needed.name} tier and above.`,
        });
      }
    }

    if (!(await this.settings.isBranchEnabled(trx, input.branchId))) {
      throw new UnprocessableEntityException({
        code: 'LOY_BRANCH_DISABLED',
        message: 'The loyalty program is not enabled for this branch.',
      });
    }

    if ((await this.ledger.getBalance(trx, customer.id)) < 0) {
      throw new UnprocessableEntityException({
        code: 'LOY_NEGATIVE_BALANCE',
        message: 'The balance is negative after a refund; earn points first.',
      });
    }

    await this.redeem.verifyIdentity(
      customer,
      input.orderId ?? input.customerId,
      input.branchId,
      input.userId,
      input.pin,
      input.phoneLast4,
    );

    const settings = await this.settings.current(trx);
    const spent = await this.redeem.spend(trx, {
      customer,
      branchId: input.branchId,
      points: reward.points_cost,
      userId: input.userId,
      deviceId: input.deviceId,
      orderId: input.orderId,
      idempotencyKey: `reward:${input.idempotencyKey}`,
      reason: `Reward: ${reward.name}`,
      settings,
      meta: { reward_id: reward.id },
    });
    const [redemption] = await trx('loy_reward_redemptions')
      .withSchema(APP)
      .insert({
        reward_id: reward.id,
        customer_id: customer.id,
        branch_id: input.branchId,
        order_id: input.orderId ?? null,
        points: reward.points_cost,
        tx_id: spent.tx_id,
        idempotency_key: input.idempotencyKey,
        redeemed_by: input.userId,
      })
      .returning<RewardRedemptionRow[]>('*');
    /* the points are spent on goods: the liability is released */
    const entryId = await this.accounting.post(trx, {
      kind: 'release',
      sourceEventId: `loy-reward:${redemption.id}`,
      parts: spent.parts,
      description: `Loyalty reward redeemed: ${reward.name}`,
      userId: input.userId,
      method: settings.accounting_method,
    });

    if (entryId) {
      await trx('loy_reward_redemptions')
        .withSchema(APP)
        .where({ id: redemption.id })
        .update({ journal_entry_id: entryId });
    }

    return {
      redemption: { ...redemption, journal_entry_id: entryId },
      reward,
      points: spent.points,
      value: spent.value,
      balance_after: spent.balance_after,
      duplicate: false,
    };
  }

  /* the customer changes their mind / the order is voided: points go back */
  async cancelRedemption(
    redemptionId: string,
    reason: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    return this.db().transaction(async (trx) => {
      const row = await trx('loy_reward_redemptions')
        .withSchema(APP)
        .where({ id: redemptionId })
        .forUpdate()
        .select<RewardRedemptionRow[]>('*')
        .first();

      if (!row) {
        throw new NotFoundException({
          code: 'LOY_REDEMPTION_NOT_FOUND',
          message: 'Reward redemption was not found.',
        });
      }

      assertBranchInScope(scope, row.branch_id);

      if (row.status === 'cancelled') {
        throw new ConflictException({
          code: 'LOY_REDEMPTION_CANCELLED',
          message: 'This redemption is already cancelled.',
        });
      }

      const settings = await this.settings.current(trx);
      const restored = await this.redeem.restoreRedemption(trx, {
        redeemTxId: row.tx_id,
        userId: user.claims.sub,
        reason,
        idempotencyKey: `restore-reward:${row.id}`,
      });
      const entryId = await this.accounting.post(trx, {
        kind: 'release_reversal',
        sourceEventId: `loy-reward-cancel:${row.id}`,
        parts: restored.restored_parts,
        description: 'Loyalty reward redemption cancelled',
        userId: user.claims.sub,
        method: settings.accounting_method,
      });

      await trx('loy_reward_redemptions')
        .withSchema(APP)
        .where({ id: row.id })
        .update({
          status: 'cancelled',
          cancelled_at: trx.fn.now(),
          cancelled_by: user.claims.sub,
          restore_tx_id: restored.tx_id,
          restore_journal_entry_id: entryId,
        });
      await writeAudit(trx, {
        entityType: 'loy_reward_redemption',
        entityId: row.id,
        eventType: 'reward_redemption_cancelled',
        after: {
          reason,
          restored_points: restored.restored_points,
          forfeited_points: restored.forfeited_points,
        },
        actorUserId: user.claims.sub,
      });

      return { redemption_id: row.id, ...restored };
    });
  }

  async listRedemptions(query: {
    customer_id?: string;
    branch_id?: string;
    page?: number;
    limit?: number;
  }) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const base = this.db()('loy_reward_redemptions as rr')
      .withSchema(APP)
      .join('loy_rewards as r', 'r.id', 'rr.reward_id');

    if (query.customer_id) void base.where('rr.customer_id', query.customer_id);
    if (query.branch_id) void base.where('rr.branch_id', query.branch_id);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('rr.id as count');
    const items = await base
      .clone()
      .select('rr.*', 'r.name as reward_name')
      .orderBy('rr.created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }
}
