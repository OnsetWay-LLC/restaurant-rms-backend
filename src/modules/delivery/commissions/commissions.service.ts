import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
  ConflictException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { fetchRestaurantToday } from '../../inventory/batches/batch-status';

import { money, rangesOverlap } from '../delivery.helpers';

import {
  CommissionTierDto,
  CreateCommissionRuleDto,
  CreateFeePolicyDto,
  ListFeePoliciesQueryDto,
  ListRulesQueryDto,
  SimulateCommissionDto,
  UpdateCommissionRuleDto,
  UpdateFeePolicyDto,
} from './dto/commission.dto';
import { CommissionsRepository } from './commissions.repository';
import type {
  CommissionRule,
  CommissionRuleView,
  CommissionSimulation,
  CommissionTier,
  FeePolicy,
  ScopeType,
  SimulationFeeLine,
  SimulationGroup,
  SimulationLine,
} from './commissions.types';

/*
 * The narrower scope wins (decision 2026-10-21, see the contract):
 * menu item > category (the nearest) > order type > branch > provider;
 * then the higher priority, then the latest effective_from.
 */
const SPECIFICITY: Record<ScopeType, number> = {
  menu_item: 5,
  category: 4,
  order_type: 3,
  branch: 2,
  provider: 1,
};

function d(value: Decimal.Value | null | undefined): Decimal {
  return new Decimal(value ?? 0);
}

/*
 * FR-DLV-010 / 011 — commission rules, fee-bearing policies and a
 * simulator on a sample basket (the same calculation the POS will
 * store on each platform order with a snapshot of the rule).
 */
@Injectable()
export class CommissionsService {
  constructor(private readonly repository: CommissionsRepository) {}

  /* ------------------------------ rules ----------------------------- */

  async rules(
    providerId: string,
    query: ListRulesQueryDto,
  ): Promise<CommissionRuleView[]> {
    await this.loadProvider(providerId);

    return this.ruleViews(
      await this.repository.listRules(this.repository.knex, providerId, {
        scope_type: query.scope_type,
        as_of: query.as_of?.slice(0, 10),
        include_inactive: query.include_inactive === 'true',
      }),
    );
  }

  async createRule(
    providerId: string,
    dto: CreateCommissionRuleDto,
    actorUserId: string,
  ): Promise<CommissionRuleView> {
    await this.loadProvider(providerId, true);

    const row: Record<string, unknown> = {
      provider_id: providerId,
      name: dto.name?.trim() || null,
      ...(await this.scope(dto.scope_type, dto.scope_id, dto.scope_value)),
      ...this.calc({
        calc_type: dto.calc_type,
        rate_percent: dto.rate_percent ?? null,
        fixed_amount: dto.fixed_amount ?? null,
        tiers: dto.tiers ?? [],
      }),
      commission_base: dto.commission_base,
      cap_amount: dto.cap_amount === undefined ? null : money(dto.cap_amount),
      priority: dto.priority ?? 0,
      effective_from: dto.effective_from.slice(0, 10),
      effective_to: dto.effective_to?.slice(0, 10) ?? null,
      notes: dto.notes?.trim() || null,
      is_active: true,
      created_by: actorUserId,
    };

    this.assertDates(
      row.effective_from as string,
      row.effective_to as string | null,
    );

    const id = await this.repository.knex.transaction(async (trx) => {
      await this.repository.lockProvider(trx, providerId);
      await this.assertNoRuleConflict(trx, row, null);

      return this.repository.insertRule(trx, row);
    });

    return this.rule(id);
  }

  async updateRule(
    id: string,
    dto: UpdateCommissionRuleDto,
    actorUserId: string,
  ): Promise<CommissionRuleView> {
    const current = await this.loadRule(id);
    const data: Record<string, unknown> = { updated_by: actorUserId };

    if (
      dto.calc_type !== undefined ||
      dto.rate_percent !== undefined ||
      dto.fixed_amount !== undefined ||
      dto.tiers !== undefined
    ) {
      Object.assign(
        data,
        this.calc({
          calc_type: dto.calc_type ?? current.calc_type,
          rate_percent:
            dto.rate_percent !== undefined
              ? dto.rate_percent
              : current.rate_percent === null
                ? null
                : Number(current.rate_percent),
          fixed_amount:
            dto.fixed_amount !== undefined
              ? dto.fixed_amount
              : current.fixed_amount === null
                ? null
                : Number(current.fixed_amount),
          tiers: dto.tiers ?? current.tiers,
        }),
      );
    }

    if (dto.name !== undefined) data.name = dto.name?.trim() || null;
    if (dto.commission_base !== undefined)
      data.commission_base = dto.commission_base;
    if (dto.cap_amount !== undefined)
      data.cap_amount = dto.cap_amount === null ? null : money(dto.cap_amount);
    if (dto.priority !== undefined) data.priority = dto.priority;
    if (dto.effective_from !== undefined)
      data.effective_from = dto.effective_from.slice(0, 10);
    if (dto.effective_to !== undefined)
      data.effective_to = dto.effective_to?.slice(0, 10) ?? null;
    if (dto.is_active !== undefined) data.is_active = dto.is_active;
    if (dto.notes !== undefined) data.notes = dto.notes?.trim() || null;

    const merged = { ...current, ...data } as Record<string, unknown>;

    this.assertDates(
      merged.effective_from as string,
      merged.effective_to as string | null,
    );

    await this.repository.knex.transaction(async (trx) => {
      await this.repository.lockProvider(trx, current.provider_id);

      if (merged.is_active) await this.assertNoRuleConflict(trx, merged, id);

      await this.repository.updateRule(trx, id, data);
    });

    return this.rule(id);
  }

  /*
   * Orders keep a snapshot of the rule they used, so a rule can go.
   */
  async removeRule(id: string): Promise<{ deleted: true }> {
    await this.loadRule(id);
    await this.repository.deleteRule(this.repository.knex, id);

    return { deleted: true };
  }

  /* ------------------------------ fee policies ---------------------- */

  async policies(
    providerId: string,
    query: ListFeePoliciesQueryDto,
  ): Promise<FeePolicy[]> {
    await this.loadProvider(providerId);

    return this.repository.listPolicies(this.repository.knex, providerId, {
      as_of: query.as_of?.slice(0, 10),
      include_inactive: query.include_inactive === 'true',
    });
  }

  async createPolicy(
    providerId: string,
    dto: CreateFeePolicyDto,
    actorUserId: string,
  ): Promise<FeePolicy> {
    await this.loadProvider(providerId, true);

    const row: Record<string, unknown> = {
      provider_id: providerId,
      fee_type: dto.fee_type,
      ...this.bearer(dto.bearer, dto.restaurant_share_percent ?? null),
      campaign_code: dto.campaign_code?.trim() || null,
      campaign_name: dto.campaign_name?.trim() || null,
      effective_from: dto.effective_from.slice(0, 10),
      effective_to: dto.effective_to?.slice(0, 10) ?? null,
      is_active: true,
      created_by: actorUserId,
    };

    this.assertDates(
      row.effective_from as string,
      row.effective_to as string | null,
    );

    const id = await this.repository.knex.transaction(async (trx) => {
      await this.repository.lockProvider(trx, providerId);
      await this.assertNoPolicyConflict(trx, row, null);

      return this.repository.insertPolicy(trx, row);
    });

    return (await this.repository.findPolicy(
      this.repository.knex,
      id,
    )) as FeePolicy;
  }

  async updatePolicy(
    id: string,
    dto: UpdateFeePolicyDto,
    actorUserId: string,
  ): Promise<FeePolicy> {
    const current = await this.loadPolicy(id);
    const data: Record<string, unknown> = { updated_by: actorUserId };

    if (
      dto.bearer !== undefined ||
      dto.restaurant_share_percent !== undefined
    ) {
      Object.assign(
        data,
        this.bearer(
          dto.bearer ?? current.bearer,
          dto.restaurant_share_percent !== undefined
            ? dto.restaurant_share_percent
            : current.restaurant_share_percent === null
              ? null
              : Number(current.restaurant_share_percent),
        ),
      );
    }

    if (dto.campaign_name !== undefined)
      data.campaign_name = dto.campaign_name?.trim() || null;
    if (dto.effective_from !== undefined)
      data.effective_from = dto.effective_from.slice(0, 10);
    if (dto.effective_to !== undefined)
      data.effective_to = dto.effective_to?.slice(0, 10) ?? null;
    if (dto.is_active !== undefined) data.is_active = dto.is_active;

    const merged = { ...current, ...data } as Record<string, unknown>;

    this.assertDates(
      merged.effective_from as string,
      merged.effective_to as string | null,
    );

    await this.repository.knex.transaction(async (trx) => {
      await this.repository.lockProvider(trx, current.provider_id);

      if (merged.is_active) await this.assertNoPolicyConflict(trx, merged, id);

      await this.repository.updatePolicy(trx, id, data);
    });

    return (await this.repository.findPolicy(
      this.repository.knex,
      id,
    )) as FeePolicy;
  }

  async removePolicy(id: string): Promise<{ deleted: true }> {
    await this.loadPolicy(id);
    await this.repository.deletePolicy(this.repository.knex, id);

    return { deleted: true };
  }

  /* ------------------------------ simulator ------------------------- */

  async simulate(
    providerId: string,
    dto: SimulateCommissionDto,
    scope: DataScope,
  ): Promise<CommissionSimulation> {
    await this.loadProvider(providerId);

    if (dto.branch_id) assertBranchInScope(scope, dto.branch_id);

    const date =
      dto.date?.slice(0, 10) ??
      (await fetchRestaurantToday(this.repository.knex));
    const orderType = dto.order_type ?? 'delivery';
    const rules = await this.repository.listRules(
      this.repository.knex,
      providerId,
      {
        as_of: date,
      },
    );
    const policies = await this.repository.listPolicies(
      this.repository.knex,
      providerId,
      { as_of: date },
    );
    const items = new Map(
      (
        await this.repository.items(
          dto.lines.flatMap((line) =>
            line.menu_item_id ? [line.menu_item_id] : [],
          ),
        )
      ).map((row) => [row.id, row.category_id]),
    );
    const parents = new Map(
      (await this.repository.categories()).map((row) => [
        row.id,
        row.parent_category_id,
      ]),
    );
    const warnings: string[] = [];
    const itemsTotal = dto.lines.reduce(
      (sum, line) => sum.plus(line.amount),
      d(0),
    );
    const deliveryFee = d(dto.delivery_fee);

    const lines: (SimulationLine & { winner: CommissionRule | null })[] =
      dto.lines.map((line, index) => {
        if (line.menu_item_id && !items.has(line.menu_item_id)) {
          throw new UnprocessableEntityException({
            code: 'MENU_ITEM_NOT_FOUND',
            message: `Line ${index + 1}: menu item was not found.`,
            line_no: index + 1,
          });
        }

        const categoryId =
          line.category_id ??
          (line.menu_item_id ? (items.get(line.menu_item_id) ?? null) : null);
        const chain: string[] = [];

        for (let current = categoryId; current && chain.length < 10;) {
          chain.push(current);
          current = parents.get(current) ?? null;
        }

        const candidates = rules
          .filter((rule) => {
            switch (rule.scope_type) {
              case 'provider':
                return true;
              case 'branch':
                return (
                  dto.branch_id !== undefined && rule.scope_id === dto.branch_id
                );
              case 'order_type':
                return rule.scope_value === orderType;
              case 'category':
                return rule.scope_id !== null && chain.includes(rule.scope_id);
              case 'menu_item':
                return rule.scope_id === (line.menu_item_id ?? null);
              default:
                return false;
            }
          })
          .sort((a, b) => {
            const bySpecificity =
              SPECIFICITY[b.scope_type] - SPECIFICITY[a.scope_type];

            if (bySpecificity !== 0) return bySpecificity;

            if (a.scope_type === 'category') {
              const byDepth =
                chain.indexOf(a.scope_id as string) -
                chain.indexOf(b.scope_id as string);

              if (byDepth !== 0) return byDepth;
            }

            if (b.priority !== a.priority) return b.priority - a.priority;

            return b.effective_from.localeCompare(a.effective_from);
          });
        const winner = candidates[0] ?? null;
        const amount = d(line.amount);
        let base = amount;

        if (winner?.commission_base === 'gross_after_tax')
          base = amount.plus(d(line.tax_amount));
        else if (winner?.commission_base === 'after_promotions')
          base = Decimal.max(0, amount.minus(d(line.discount_amount)));
        else if (
          winner?.commission_base === 'including_delivery_fee' &&
          itemsTotal.greaterThan(0)
        )
          base = amount.plus(deliveryFee.mul(amount).div(itemsTotal));

        const reason = winner
          ? `${winner.scope_type} rule` +
            (candidates.length > 1
              ? ` (won over ${candidates.length - 1} other)`
              : '')
          : 'no rule in force for this line';

        if (!winner) warnings.push(`NO_RULE_LINE_${index + 1}`);

        return {
          line_no: index + 1,
          menu_item_id: line.menu_item_id ?? null,
          category_id: categoryId,
          amount: money(amount),
          base: money(base),
          rule: winner
            ? {
                id: winner.id,
                name: winner.name,
                scope_type: winner.scope_type,
                calc_type: winner.calc_type,
                commission_base: winner.commission_base,
                priority: winner.priority,
              }
            : null,
          reason,
          winner,
        };
      });

    /* one rule per line; amounts per rule on the summed base */
    const groups: SimulationGroup[] = [];
    let commission = d(0);

    for (const rule of [
      ...new Map(
        lines.flatMap((line) =>
          line.winner ? [[line.winner.id, line.winner] as const] : [],
        ),
      ).values(),
    ]) {
      const own = lines.filter((line) => line.winner?.id === rule.id);
      const base = own.reduce((sum, line) => sum.plus(line.base), d(0));
      let amount = this.ruleAmount(rule, base);
      let capped: Decimal | null = null;

      if (rule.cap_amount !== null && amount.greaterThan(rule.cap_amount)) {
        capped = amount.minus(rule.cap_amount);
        amount = d(rule.cap_amount);
      }

      commission = commission.plus(amount);
      groups.push({
        rule_id: rule.id,
        line_nos: own.map((line) => line.line_no),
        base: money(base),
        commission: money(amount),
        cap_applied: capped !== null,
        capped_amount: capped ? money(capped) : null,
      });
    }

    const feeLines: SimulationFeeLine[] = (dto.fees ?? []).map((fee) => {
      const code = fee.campaign_code?.trim() || null;
      const policy =
        (code
          ? policies.find(
              (p) => p.fee_type === fee.fee_type && p.campaign_code === code,
            )
          : undefined) ??
        policies.find(
          (p) => p.fee_type === fee.fee_type && p.campaign_code === null,
        ) ??
        null;
      const amount = d(fee.amount);
      let restaurant = d(0);
      let provider = d(0);
      let customer = d(0);

      if (!policy) {
        warnings.push(`NO_FEE_POLICY_${fee.fee_type.toUpperCase()}`);
      } else if (policy.bearer === 'restaurant') restaurant = amount;
      else if (policy.bearer === 'provider') provider = amount;
      else if (policy.bearer === 'customer') customer = amount;
      else {
        restaurant = amount.mul(d(policy.restaurant_share_percent)).div(100);
        provider = amount.minus(restaurant);
      }

      return {
        fee_type: fee.fee_type,
        amount: money(amount),
        bearer: policy?.bearer ?? null,
        restaurant_amount: money(restaurant),
        provider_amount: money(provider),
        customer_amount: money(customer),
        policy: policy
          ? {
              id: policy.id,
              campaign_code: policy.campaign_code,
              campaign_name: policy.campaign_name,
            }
          : null,
      };
    });
    /* the tip goes to the driver: not in the restaurant payout */
    const restaurantShare = feeLines
      .filter((line) => line.fee_type !== 'driver_tip')
      .reduce((sum, line) => sum.plus(line.restaurant_amount), d(0));
    const commissionTotal = d(money(commission));

    return {
      provider_id: providerId,
      branch_id: dto.branch_id ?? null,
      order_type: orderType,
      date,
      currency_code: await this.repository.currency(dto.branch_id ?? null),
      items_total: money(itemsTotal),
      lines: lines.map(({ winner: _winner, ...line }) => {
        void _winner;

        return line;
      }),
      groups,
      expected_commission: money(commissionTotal),
      fee_lines: feeLines,
      restaurant_fee_share: money(restaurantShare),
      expected_net_payout: money(
        itemsTotal.minus(commissionTotal).minus(restaurantShare),
      ),
      warnings,
    };
  }

  /* ------------------------------ helpers --------------------------- */

  private ruleAmount(rule: CommissionRule, base: Decimal): Decimal {
    const rate = d(rule.rate_percent);
    const fixed = d(rule.fixed_amount);

    switch (rule.calc_type) {
      case 'percentage':
        return base.mul(rate).div(100);
      case 'fixed_amount':
        return fixed;
      case 'hybrid':
        return base.mul(rate).div(100).plus(fixed);
      case 'tiered': {
        const tier = rule.tiers.find(
          (row) => row.up_to === null || base.lessThanOrEqualTo(row.up_to),
        );

        if (!tier) return d(0);

        return tier.type === 'fixed'
          ? d(tier.value)
          : base.mul(tier.value).div(100);
      }
      default:
        return d(0);
    }
  }

  private async scope(
    scopeType: ScopeType,
    scopeId: string | undefined,
    scopeValue: string | undefined,
  ): Promise<Record<string, unknown>> {
    const fail = (message: string): never => {
      throw new UnprocessableEntityException({
        code: 'DLV_INVALID_SCOPE',
        message,
      });
    };

    if (scopeType === 'provider') {
      if (scopeId || scopeValue)
        fail('A provider-wide rule has no scope_id / scope_value.');

      return { scope_type: scopeType, scope_id: null, scope_value: null };
    }

    if (scopeType === 'order_type') {
      if (!scopeValue)
        fail('An order_type rule needs scope_value (delivery / pickup).');

      return { scope_type: scopeType, scope_id: null, scope_value: scopeValue };
    }

    if (!scopeId) fail(`A ${scopeType} rule needs scope_id.`);

    const table =
      scopeType === 'branch'
        ? 'branches'
        : scopeType === 'category'
          ? 'mnu_categories'
          : 'mnu_items';
    const [found] = await this.repository.names(table, [scopeId as string]);

    if (!found) fail(`The ${scopeType} was not found.`);

    return { scope_type: scopeType, scope_id: scopeId, scope_value: null };
  }

  private calc(input: {
    calc_type: CommissionRule['calc_type'];
    rate_percent: number | null;
    fixed_amount: number | null;
    tiers: (CommissionTierDto | CommissionTier)[];
  }): Record<string, unknown> {
    const fail = (message: string): never => {
      throw new UnprocessableEntityException({
        code: 'DLV_INVALID_COMMISSION',
        message,
      });
    };
    const needsRate =
      input.calc_type === 'percentage' || input.calc_type === 'hybrid';
    const needsFixed =
      input.calc_type === 'fixed_amount' || input.calc_type === 'hybrid';

    if (needsRate && input.rate_percent === null)
      fail('rate_percent is required.');
    if (needsFixed && input.fixed_amount === null)
      fail('fixed_amount is required.');

    let tiers: CommissionTier[] = [];

    if (input.calc_type === 'tiered') {
      if (input.tiers.length === 0) fail('A tiered rule needs tiers.');

      let previous = 0;

      input.tiers.forEach((tier, index) => {
        const last = index === input.tiers.length - 1;

        if (last !== (tier.up_to === null))
          fail('Only the last tier has up_to null.');
        if (tier.up_to !== null) {
          if (tier.up_to <= previous)
            fail('up_to must go up from tier to tier.');
          previous = tier.up_to;
        }
        if (tier.type === 'percent' && tier.value > 100)
          fail('A percent tier is 0–100.');
      });

      tiers = input.tiers.map((tier) => ({
        up_to: tier.up_to,
        type: tier.type,
        value: Number(new Decimal(tier.value).toFixed(4)),
      }));
    }

    return {
      calc_type: input.calc_type,
      rate_percent: needsRate
        ? new Decimal(input.rate_percent as number).toFixed(4)
        : null,
      fixed_amount: needsFixed ? money(input.fixed_amount as number) : null,
      tiers: JSON.stringify(tiers),
    };
  }

  private bearer(
    bearer: FeePolicy['bearer'],
    share: number | null,
  ): Record<string, unknown> {
    if (bearer === 'shared' && share === null) {
      throw new UnprocessableEntityException({
        code: 'DLV_SHARE_REQUIRED',
        message: 'A shared fee needs restaurant_share_percent.',
      });
    }

    return {
      bearer,
      restaurant_share_percent:
        bearer === 'shared' ? new Decimal(share as number).toFixed(4) : null,
    };
  }

  private assertDates(from: string, to: string | null): void {
    if (to !== null && to < from) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE_RANGE',
        message: 'effective_to must not be before effective_from.',
      });
    }
  }

  private async assertNoRuleConflict(
    trx: Knex.Transaction,
    rule: Record<string, unknown>,
    selfId: string | null,
  ): Promise<void> {
    const others = await this.repository.listRules(
      trx,
      rule.provider_id as string,
      {},
    );
    const conflict = others.find(
      (other) =>
        other.id !== selfId &&
        other.scope_type === rule.scope_type &&
        (other.scope_id ?? null) ===
          ((rule.scope_id as string | null) ?? null) &&
        (other.scope_value ?? null) ===
          ((rule.scope_value as string | null) ?? null) &&
        other.priority === rule.priority &&
        rangesOverlap(
          other.effective_from,
          other.effective_to,
          rule.effective_from as string,
          (rule.effective_to as string | null) ?? null,
        ),
    );

    if (conflict) {
      throw new UnprocessableEntityException({
        code: 'DLV_COMMISSION_RULE_CONFLICT',
        message:
          'Another active rule has the same scope and priority for overlapping dates.',
        rule_id: conflict.id,
        rule_name: conflict.name,
      });
    }
  }

  private async assertNoPolicyConflict(
    trx: Knex.Transaction,
    policy: Record<string, unknown>,
    selfId: string | null,
  ): Promise<void> {
    const others = await this.repository.listPolicies(
      trx,
      policy.provider_id as string,
      {},
    );
    const conflict = others.find(
      (other) =>
        other.id !== selfId &&
        other.fee_type === policy.fee_type &&
        (other.campaign_code ?? null) ===
          ((policy.campaign_code as string | null) ?? null) &&
        rangesOverlap(
          other.effective_from,
          other.effective_to,
          policy.effective_from as string,
          (policy.effective_to as string | null) ?? null,
        ),
    );

    if (conflict) {
      throw new UnprocessableEntityException({
        code: 'DLV_FEE_POLICY_CONFLICT',
        message:
          'Another active policy covers this fee (and campaign) for overlapping dates.',
        policy_id: conflict.id,
      });
    }
  }

  private async ruleViews(
    rules: CommissionRule[],
  ): Promise<CommissionRuleView[]> {
    const ids = (type: ScopeType) =>
      rules.flatMap((rule) =>
        rule.scope_type === type && rule.scope_id ? [rule.scope_id] : [],
      );
    const labels = new Map(
      [
        ...(await this.repository.names('branches', ids('branch'))),
        ...(await this.repository.names('mnu_categories', ids('category'))),
        ...(await this.repository.names('mnu_items', ids('menu_item'))),
      ].map((row) => [row.id, row.name]),
    );

    return rules.map((rule) => ({
      ...rule,
      scope_label: rule.scope_id
        ? (labels.get(rule.scope_id) ?? null)
        : rule.scope_value,
    }));
  }

  private async rule(id: string): Promise<CommissionRuleView> {
    const [view] = await this.ruleViews([await this.loadRule(id)]);

    return view;
  }

  private async loadRule(id: string): Promise<CommissionRule> {
    const rule = await this.repository.findRule(this.repository.knex, id);

    if (!rule) {
      throw new NotFoundException({
        code: 'DLV_COMMISSION_RULE_NOT_FOUND',
        message: 'Commission rule was not found.',
      });
    }

    return rule;
  }

  private async loadPolicy(id: string): Promise<FeePolicy> {
    const policy = await this.repository.findPolicy(this.repository.knex, id);

    if (!policy) {
      throw new NotFoundException({
        code: 'DLV_FEE_POLICY_NOT_FOUND',
        message: 'Fee policy was not found.',
      });
    }

    return policy;
  }

  private async loadProvider(id: string, forChange = false): Promise<void> {
    const provider = await this.repository.provider(id);

    if (!provider) {
      throw new NotFoundException({
        code: 'DLV_PROVIDER_NOT_FOUND',
        message: 'Delivery company was not found.',
      });
    }

    if (forChange && provider.archived_at) {
      throw new ConflictException({
        code: 'DLV_PROVIDER_ARCHIVED',
        message: 'The delivery company is archived.',
      });
    }
  }
}
