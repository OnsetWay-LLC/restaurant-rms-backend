import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { CrmAuditService } from '../common/crm-audit.service';
import type {
  CreateVipTierDto,
  SetVipDiscountPolicyDto,
  UpdateVipTierDto,
  VipHistoryQueryDto,
  VipOverrideDto,
} from '../dto/vip.dto';

import { findLadderConflict } from './vip-ladder';
import type { LadderTier } from './vip-ladder';

const APP = 'app';

export interface VipTierRow {
  id: string;
  tier_code: string;
  name: string;
  min_spend_threshold: string;
  min_visit_count: number;
  evaluation_window_days: number;
  demotion_grace_days: number;
  priority: number;
  is_active: boolean;
  created_at: Date;
  updated_at: Date | null;
}

export interface VipStatusRow {
  tier_id: string;
  tier_code: string;
  tier_name: string;
  priority: number;
  effective_from: Date;
  at_risk_since: Date | null;
}

export interface PolicyRow {
  id: string;
  tier_id: string;
  discount_type: string;
  discount_value: string;
  max_discount_amount: string | null;
  scope: string;
  stackable: boolean;
}

function toLadder(row: VipTierRow): LadderTier {
  return {
    tier_code: row.tier_code,
    priority: row.priority,
    min_spend_threshold: Number(row.min_spend_threshold),
    min_visit_count: row.min_visit_count,
  };
}

/*
 * FR-CRM-002 — VIP tiers, the manual override and its history; and the
 * per-tier discount policy of FR-CRM-003 (the policy is configuration; the
 * POS applies it as a "vip_auto" discount line in its own phase).
 */
@Injectable()
export class VipService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: CrmAuditService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ tiers --------------------------- */

  async listTiers(includeInactive = false) {
    const q = this.db()<VipTierRow>('crm_vip_tiers')
      .withSchema(APP)
      .orderBy('priority', 'asc');

    if (!includeInactive) q.where({ is_active: true });

    const tiers = await q;
    const policies = await this.db()<PolicyRow>('crm_vip_discount_policies')
      .withSchema(APP)
      .whereIn(
        'tier_id',
        tiers.map((t) => t.id),
      );
    const byTier = new Map(policies.map((p) => [p.tier_id, p]));

    return tiers.map((t) => ({
      ...t,
      discount_policy: byTier.get(t.id) ?? null,
    }));
  }

  private async requireTier(
    id: string,
    db: Knex | Knex.Transaction = this.db(),
  ): Promise<VipTierRow> {
    const row = await db<VipTierRow>('crm_vip_tiers')
      .withSchema(APP)
      .where({ id })
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CRM_VIP_TIER_NOT_FOUND',
        message: 'VIP tier was not found.',
      });
    }

    return row;
  }

  private async assertLadder(
    candidate: LadderTier,
    exceptCode: string | null,
    db: Knex | Knex.Transaction,
  ): Promise<void> {
    const active = await db<VipTierRow>('crm_vip_tiers')
      .withSchema(APP)
      .where({ is_active: true });

    const ladder = active
      .filter((t) => t.tier_code !== exceptCode)
      .map(toLadder);

    if (ladder.some((t) => t.priority === candidate.priority)) {
      throw new ConflictException({
        code: 'CRM_VIP_TIER_PRIORITY_TAKEN',
        message: 'Another active tier already has this priority.',
      });
    }

    const conflict = findLadderConflict([...ladder, candidate]);

    if (conflict) {
      throw new ConflictException({
        code: 'CRM_VIP_TIER_OVERLAP',
        message:
          'A higher-priority tier must require at least as much spend and visits as the tier below it, and more in one of them.',
        lower_tier: conflict.lower,
        higher_tier: conflict.higher,
      });
    }
  }

  async createTier(dto: CreateVipTierDto, user: AuthenticatedUserContext) {
    return this.db().transaction(async (trx) => {
      const exists = await trx<{ id: string; tier_code: string }>(
        'crm_vip_tiers',
      )
        .withSchema(APP)
        .where({ tier_code: dto.tier_code })
        .first();

      if (exists) {
        throw new ConflictException({
          code: 'CRM_VIP_TIER_CODE_EXISTS',
          message: 'A tier with this code already exists.',
        });
      }

      await this.assertLadder(
        {
          tier_code: dto.tier_code,
          priority: dto.priority,
          min_spend_threshold: dto.min_spend_threshold,
          min_visit_count: dto.min_visit_count,
        },
        null,
        trx,
      );

      const [row] = await trx('crm_vip_tiers')
        .withSchema(APP)
        .insert({
          tier_code: dto.tier_code,
          name: dto.name.trim(),
          min_spend_threshold: dto.min_spend_threshold,
          min_visit_count: dto.min_visit_count,
          evaluation_window_days: dto.evaluation_window_days ?? 365,
          demotion_grace_days: dto.demotion_grace_days ?? 30,
          priority: dto.priority,
        })
        .returning<VipTierRow[]>('*');

      await this.audit.record(
        {
          customerId: null,
          entityType: 'crm_vip_tier',
          entityId: row.id,
          eventType: 'vip_tier_created',
          after: row,
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return row;
    });
  }

  async updateTier(
    id: string,
    dto: UpdateVipTierDto,
    user: AuthenticatedUserContext,
  ) {
    return this.db().transaction(async (trx) => {
      const before = await this.requireTier(id, trx);
      const next = {
        name: dto.name?.trim() ?? before.name,
        min_spend_threshold:
          dto.min_spend_threshold ?? Number(before.min_spend_threshold),
        min_visit_count: dto.min_visit_count ?? before.min_visit_count,
        evaluation_window_days:
          dto.evaluation_window_days ?? before.evaluation_window_days,
        demotion_grace_days:
          dto.demotion_grace_days ?? before.demotion_grace_days,
        priority: dto.priority ?? before.priority,
        is_active: dto.is_active ?? before.is_active,
      };

      if (before.is_active && !next.is_active) {
        const used = await trx('crm_customer_vip_status')
          .withSchema(APP)
          .where({ tier_id: id })
          .count<{ count: string }[]>({ count: '*' })
          .first();

        if (Number(used?.count ?? 0) > 0) {
          throw new ConflictException({
            code: 'CRM_VIP_TIER_IN_USE',
            message:
              'Customers are on this tier. Move them first; the tier is archived, never deleted.',
          });
        }
      }

      if (next.is_active) {
        await this.assertLadder(
          {
            tier_code: before.tier_code,
            priority: next.priority,
            min_spend_threshold: next.min_spend_threshold,
            min_visit_count: next.min_visit_count,
          },
          before.tier_code,
          trx,
        );
      }

      const [row] = await trx('crm_vip_tiers')
        .withSchema(APP)
        .where({ id })
        .update({ ...next, updated_at: trx.fn.now() })
        .returning<VipTierRow[]>('*');

      await this.audit.record(
        {
          customerId: null,
          entityType: 'crm_vip_tier',
          entityId: id,
          eventType: 'vip_tier_updated',
          before,
          after: row,
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return row;
    });
  }

  /*
   * B14: a tier nobody ever used can be deleted (with its discount policy).
   * A tier that customers sit on, or that appears in the tier history, is
   * 409 CRM_VIP_TIER_IN_USE (archive it with is_active=false instead).
   */
  async deleteTier(id: string, user: AuthenticatedUserContext) {
    await this.db().transaction(async (trx) => {
      const before = await this.requireTier(id, trx);
      const onTier = await trx('crm_customer_vip_status')
        .withSchema(APP)
        .where({ tier_id: id })
        .count<{ count: string }[]>({ count: '*' })
        .first();
      const inHistory = await trx('crm_vip_tier_history')
        .withSchema(APP)
        .where((w) => {
          void w.where({ from_tier_id: id }).orWhere({ to_tier_id: id });
        })
        .count<{ count: string }[]>({ count: '*' })
        .first();

      if (Number(onTier?.count ?? 0) > 0 || Number(inHistory?.count ?? 0) > 0) {
        throw new ConflictException({
          code: 'CRM_VIP_TIER_IN_USE',
          message:
            'Customers are, or were, on this tier. Archive it with is_active=false instead.',
        });
      }

      await trx('crm_vip_discount_policies')
        .withSchema(APP)
        .where({ tier_id: id })
        .delete();
      await trx('crm_vip_tiers').withSchema(APP).where({ id }).delete();

      await this.audit.record(
        {
          customerId: null,
          entityType: 'crm_vip_tier',
          entityId: id,
          eventType: 'vip_tier_deleted',
          before,
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });
  }

  /* ------------------------- discount policy ---------------------- */

  async setPolicy(
    tierId: string,
    dto: SetVipDiscountPolicyDto,
    user: AuthenticatedUserContext,
  ) {
    if (dto.discount_type === 'percentage' && dto.discount_value > 100) {
      throw new UnprocessableEntityException({
        code: 'CRM_VIP_DISCOUNT_INVALID',
        message: 'A percentage discount cannot exceed 100.',
      });
    }

    return this.db().transaction(async (trx) => {
      await this.requireTier(tierId, trx);

      const before = await trx<PolicyRow>('crm_vip_discount_policies')
        .withSchema(APP)
        .where({ tier_id: tierId })
        .first();

      const values = {
        discount_type: dto.discount_type,
        discount_value: dto.discount_value,
        max_discount_amount: dto.max_discount_amount ?? null,
        scope: dto.scope ?? 'whole_order',
        stackable: dto.stackable ?? false,
      };

      const [row] = await trx('crm_vip_discount_policies')
        .withSchema(APP)
        .insert({ tier_id: tierId, ...values })
        .onConflict('tier_id')
        .merge({ ...values, updated_at: trx.fn.now() })
        .returning<PolicyRow[]>('*');

      await this.audit.record(
        {
          customerId: null,
          entityType: 'crm_vip_discount_policy',
          entityId: row.id,
          eventType: 'vip_discount_policy_set',
          before: before ?? null,
          after: row,
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return row;
    });
  }

  async removePolicy(tierId: string, user: AuthenticatedUserContext) {
    await this.db().transaction(async (trx) => {
      const before = await trx<PolicyRow>('crm_vip_discount_policies')
        .withSchema(APP)
        .where({ tier_id: tierId })
        .first();

      if (!before) {
        throw new NotFoundException({
          code: 'CRM_VIP_POLICY_NOT_FOUND',
          message: 'This tier has no discount policy.',
        });
      }

      await trx('crm_vip_discount_policies')
        .withSchema(APP)
        .where({ tier_id: tierId })
        .delete();

      await this.audit.record(
        {
          customerId: null,
          entityType: 'crm_vip_discount_policy',
          entityId: before.id,
          eventType: 'vip_discount_policy_removed',
          before,
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });
  }

  /* ----------------------- customer status ------------------------ */

  async override(
    customerId: string,
    dto: VipOverrideDto,
    user: AuthenticatedUserContext,
  ) {
    const reason = (dto.reason ?? '').trim();

    if (reason.length < 3) {
      throw new UnprocessableEntityException({
        code: 'CRM_VIP_REASON_REQUIRED',
        message: 'A reason is required for a manual VIP change.',
      });
    }

    const toTierId = dto.tier_id ?? null;

    await this.db().transaction(async (trx) => {
      const customer = await trx<{ id: string; anonymized_at: Date | null }>(
        'crm_customers',
      )
        .withSchema(APP)
        .select('id', 'anonymized_at')
        .where({ id: customerId })
        .forUpdate()
        .first();

      if (!customer) {
        throw new NotFoundException({
          code: 'CRM_CUSTOMER_NOT_FOUND',
          message: 'Customer was not found.',
        });
      }

      if (customer.anonymized_at) {
        throw new ConflictException({
          code: 'CRM_CUSTOMER_ANONYMIZED',
          message: 'An anonymized customer file cannot be changed.',
        });
      }

      if (toTierId) {
        const tier = await this.requireTier(toTierId, trx);

        if (!tier.is_active) {
          throw new UnprocessableEntityException({
            code: 'CRM_VIP_TIER_INACTIVE',
            message: 'This tier is archived.',
          });
        }
      }

      const current = await trx<{
        tier_id: string;
        customer_id: string;
      }>('crm_customer_vip_status')
        .withSchema(APP)
        .where({ customer_id: customerId })
        .first();

      const fromTierId = current?.tier_id ?? null;

      if (fromTierId === toTierId) {
        throw new ConflictException({
          code: 'CRM_VIP_NO_CHANGE',
          message: 'The customer is already on this tier.',
        });
      }

      if (toTierId) {
        await trx('crm_customer_vip_status')
          .withSchema(APP)
          .insert({
            customer_id: customerId,
            tier_id: toTierId,
            effective_from: trx.fn.now(),
            at_risk_since: null,
          })
          .onConflict('customer_id')
          .merge({
            tier_id: toTierId,
            effective_from: trx.fn.now(),
            at_risk_since: null,
          });
      } else {
        await trx('crm_customer_vip_status')
          .withSchema(APP)
          .where({ customer_id: customerId })
          .delete();
      }

      await trx('crm_vip_tier_history').withSchema(APP).insert({
        customer_id: customerId,
        from_tier_id: fromTierId,
        to_tier_id: toTierId,
        trigger_type: 'manual',
        reason,
        changed_by: user.claims.sub,
      });

      await this.audit.record(
        {
          customerId,
          entityType: 'crm_customer_vip_status',
          entityId: customerId,
          eventType: 'vip_tier_changed',
          before: { tier_id: fromTierId },
          after: { tier_id: toTierId, trigger_type: 'manual', reason },
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });

    return this.status(customerId);
  }

  async status(customerId: string) {
    const customer = await this.db()<{ id: string }>('crm_customers')
      .withSchema(APP)
      .select('id')
      .where({ id: customerId })
      .first();

    if (!customer) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'Customer was not found.',
      });
    }

    const row = await this.db()('crm_customer_vip_status as vs')
      .withSchema(APP)
      .join('crm_vip_tiers as t', 't.id', 'vs.tier_id')
      .where('vs.customer_id', customerId)
      .select<VipStatusRow[]>(
        'vs.tier_id',
        't.tier_code',
        't.name as tier_name',
        't.priority',
        'vs.effective_from',
        'vs.at_risk_since',
      )
      .first();

    return { customer_id: customerId, vip: row ?? null };
  }

  async history(customerId: string, query: VipHistoryQueryDto) {
    await this.status(customerId);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;

    const build = () =>
      this.db()('crm_vip_tier_history as h')
        .withSchema(APP)
        .leftJoin('crm_vip_tiers as f', 'f.id', 'h.from_tier_id')
        .leftJoin('crm_vip_tiers as t', 't.id', 'h.to_tier_id')
        .where('h.customer_id', customerId);

    const [items, count] = await Promise.all([
      build()
        .select(
          'h.id',
          'f.tier_code as from_tier_code',
          't.tier_code as to_tier_code',
          'h.trigger_type',
          'h.reason',
          'h.changed_by',
          'h.changed_at',
        )
        .orderBy('h.changed_at', 'desc')
        .limit(limit)
        .offset((page - 1) * limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return { items, total: Number(count?.count ?? 0), page, limit };
  }
}
