import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import { parseConditionTree, validateConditionTree } from './engine/conditions';
import type { BenefitDef, BenefitType, PromoDef } from './engine/engine.types';
import type {
  BenefitDto,
  CreatePromotionDto,
  CreateRuleDto,
  ListPromotionsQueryDto,
  PromoParamsDto,
  ReplaceBenefitsDto,
  ReplaceConflictsDto,
  ReplaceCustomerScopeDto,
  ReplaceLimitsDto,
  ReplaceScheduleDto,
  ReplaceScopeDto,
  ReplaceSlotsDto,
  ReplaceStackingDto,
  ReplaceTiersDto,
  UpdatePromotionDto,
} from './dto/promotion.dto';
import { PromotionCompilerService } from './promotion-compiler.service';
import {
  APP,
  conflict,
  notFound,
  pageOf,
  unprocessable,
} from './promotions.common';
import type { Db, PromotionRow } from './promotions.common';

/* which benefit types a promotion type may carry on its rules (FR-PRM-003) */
const ALLOWED_BENEFITS: Record<string, BenefitType[]> = {
  percentage_discount: ['percentage_discount'],
  fixed_amount_discount: ['fixed_amount_discount'],
  fixed_price: ['fixed_price'],
  bogo: ['bogo'],
  cross_item: ['cross_item'],
  second_item_discount: ['second_item_discount'],
  free_gift: ['free_item'],
  free_delivery: ['free_delivery'],
  loyalty_multiplier: ['points_multiplier', 'bonus_points'],
  coupon: [
    'percentage_discount',
    'fixed_amount_discount',
    'fixed_price',
    'free_item',
    'free_delivery',
    'bogo',
  ],
  tiered_discount: ['points_multiplier', 'bonus_points'],
  bundle: ['points_multiplier', 'bonus_points'],
  combo: ['points_multiplier', 'bonus_points'],
};

export interface PromotionListRow {
  id: string;
  code: string;
  version_no: number;
  name_ar: string;
  name_en: string | null;
  promo_type: string;
  status: string;
  priority: number;
  exclusivity: string;
  valid_from: Date | null;
  valid_to: Date | null;
  requires_coupon: boolean;
  pause_reason: string | null;
  updated_at: Date | null;
  created_at: Date;
}

const EDITABLE = ['draft', 'rejected'];
const LIVE = ['scheduled', 'active', 'paused'];

@Injectable()
export class PromotionsAdminService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly compiler: PromotionCompilerService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ reads ----------------------------- */

  async requireRow(db: Db, id: string): Promise<PromotionRow> {
    const row = await db('prm_promotions')
      .withSchema(APP)
      .where({ id })
      .select<PromotionRow[]>('*')
      .first();

    if (!row)
      throw notFound('PRM_PROMOTION_NOT_FOUND', 'Promotion was not found.');

    return row;
  }

  async list(query: ListPromotionsQueryDto, scope: DataScope) {
    const { page, limit, offset } = pageOf(query.page, query.limit);
    const base = this.db()('prm_promotions as p').withSchema(APP);

    if (query.status) base.whereIn('p.status', query.status.split(','));
    if (query.type) base.whereIn('p.promo_type', query.type.split(','));

    if (query.q) {
      const like = `%${query.q.toLowerCase()}%`;

      base.where((b) => {
        void b
          .whereRaw('lower(p.code) LIKE ?', [like])
          .orWhereRaw('lower(p.name_ar) LIKE ?', [like])
          .orWhereRaw("lower(coalesce(p.name_en, '')) LIKE ?", [like]);
      });
    }

    if (query.current_only) {
      base.whereRaw(
        `p.version_no = (SELECT max(v.version_no) FROM ${APP}.prm_promotions v WHERE v.code = p.code)`,
      );
    }

    /* a branch sees the promotions that run on its branches */
    const branchIds = query.branch_id
      ? [query.branch_id]
      : scope.all_branches
        ? null
        : scope.branch_ids;

    if (branchIds) {
      base.where((b) => {
        void b
          .where('p.all_branches', true)
          .orWhereExists(
            this.db()('prm_promotion_branches as pb')
              .withSchema(APP)
              .select(this.db().raw('1'))
              .whereRaw('pb.promotion_id = p.id')
              .andWhere('pb.scope_mode', 'include')
              .whereIn('pb.branch_id', branchIds),
          );
      });
    }

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('p.id as count');
    const items = await base
      .clone()
      .select<PromotionListRow[]>(
        'p.id',
        'p.code',
        'p.version_no',
        'p.name_ar',
        'p.name_en',
        'p.promo_type',
        'p.status',
        'p.priority',
        'p.exclusivity',
        'p.valid_from',
        'p.valid_to',
        'p.requires_coupon',
        'p.pause_reason',
        'p.updated_at',
        'p.created_at',
      )
      .orderBy([{ column: 'p.created_at', order: 'desc' }, { column: 'p.id' }])
      .limit(limit)
      .offset(offset);
    const total = Number(count);

    return {
      data: items,
      page,
      limit,
      total,
      has_next: offset + items.length < total,
    };
  }

  async get(id: string) {
    const row = await this.requireRow(this.db(), id);
    const definition = await this.compiler.compile(this.db(), id);
    const approvals = await this.db()('prm_promotion_approvals')
      .withSchema(APP)
      .where({ promotion_id: id })
      .orderBy('decided_at')
      .select<Record<string, unknown>[]>('*');
    const { ruleset_snapshot: snapshot, ...rest } = row;

    void snapshot;

    return { ...rest, definition, approvals };
  }

  async usage(id: string) {
    const row = await this.requireRow(this.db(), id);
    const counters = await this.db()('prm_usage_counters')
      .withSchema(APP)
      .where({ promotion_code: row.code })
      .orderBy('scope_key')
      .select<{ scope_key: string; used_count: number; used_amount: string }[]>(
        'scope_key',
        'used_count',
        'used_amount',
      );
    const limits = await this.db()('prm_promotion_limits')
      .withSchema(APP)
      .where({ promotion_id: id })
      .select<{ limit_type: string; limit_value: string }[]>(
        'limit_type',
        'limit_value',
      );
    const total = counters.find((c) => c.scope_key === 'total');
    const budget = limits.find(
      (l) =>
        l.limit_type === 'budget_amount' ||
        l.limit_type === 'max_total_discount_amount',
    );
    const maxCount = limits.find(
      (l) => l.limit_type === 'max_total_redemptions',
    );
    const usedAmount = new Decimal(total?.used_amount ?? 0);
    const percent = budget
      ? usedAmount
          .div(budget.limit_value)
          .times(100)
          .toDecimalPlaces(2)
          .toNumber()
      : maxCount
        ? new Decimal(total?.used_count ?? 0)
            .div(maxCount.limit_value)
            .times(100)
            .toDecimalPlaces(2)
            .toNumber()
        : null;

    return {
      promotion_id: id,
      code: row.code,
      used_count: total?.used_count ?? 0,
      used_amount: usedAmount.toFixed(4),
      budget: budget ? new Decimal(budget.limit_value).toFixed(4) : null,
      max_redemptions: maxCount ? Number(maxCount.limit_value) : null,
      percent,
      pause_reason: row.pause_reason,
      counters,
    };
  }

  /* ------------------------------ helpers --------------------------- */

  async audit(
    db: Db,
    promotionId: string | null,
    entityType: string,
    eventType: string,
    before: unknown,
    after: unknown,
    userId: string | null,
  ): Promise<void> {
    await db('prm_audit_events')
      .withSchema(APP)
      .insert({
        promotion_id: promotionId,
        entity_type: entityType,
        event_type: eventType,
        before_value:
          before === undefined || before === null
            ? null
            : JSON.stringify(before),
        after_value:
          after === undefined || after === null ? null : JSON.stringify(after),
        actor_user_id: userId,
      });
  }

  /* BR-PRM-02: only a draft (or a rejected one) can be edited */
  private async lockEditable(
    trx: Knex.Transaction,
    id: string,
  ): Promise<PromotionRow> {
    const row = await trx('prm_promotions')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<PromotionRow[]>('*')
      .first();

    if (!row)
      throw notFound('PRM_PROMOTION_NOT_FOUND', 'Promotion was not found.');

    if (LIVE.includes(row.status)) {
      throw conflict(
        'PRM_ACTIVE_IMMUTABLE',
        'A live promotion cannot be changed. Create a new version instead.',
      );
    }

    if (!EDITABLE.includes(row.status)) {
      throw conflict(
        'PRM_NOT_EDITABLE',
        `A promotion in status ${row.status} cannot be edited.`,
      );
    }

    return row;
  }

  /* an edit after a rejection puts the promotion back to draft */
  private async afterEdit(
    trx: Knex.Transaction,
    row: PromotionRow,
    userId: string,
  ): Promise<void> {
    await trx('prm_promotions').withSchema(APP).where({ id: row.id }).update({
      status: 'draft',
      updated_by: userId,
      updated_at: trx.fn.now(),
    });
    await this.compiler.refreshSnapshot(trx, row.id);
  }

  private async assertRefs(
    db: Db,
    itemIds: string[],
    categoryIds: string[],
  ): Promise<void> {
    const items = [...new Set(itemIds)];
    const categories = [...new Set(categoryIds)];

    if (items.length > 0) {
      const found = await db('mnu_items')
        .withSchema(APP)
        .whereIn('id', items)
        .select<{ id: string }[]>('id');

      if (found.length !== items.length) {
        throw unprocessable(
          'PRM_REFERENCE_NOT_FOUND',
          'One of the menu items in the promotion does not exist.',
        );
      }
    }

    if (categories.length > 0) {
      const found = await db('mnu_categories')
        .withSchema(APP)
        .whereIn('id', categories)
        .select<{ id: string }[]>('id');

      if (found.length !== categories.length) {
        throw unprocessable(
          'PRM_REFERENCE_NOT_FOUND',
          'One of the categories in the promotion does not exist.',
        );
      }
    }
  }

  private async assertBranches(db: Db, ids: string[]): Promise<void> {
    const unique = [...new Set(ids)];

    if (unique.length === 0) return;

    const found = await db('branches')
      .withSchema(APP)
      .whereIn('id', unique)
      .select<{ id: string }[]>('id');

    if (found.length !== unique.length) {
      throw unprocessable(
        'PRM_BRANCH_NOT_FOUND',
        'One of the branches does not exist.',
      );
    }
  }

  private paramsRefs(params: PromoParamsDto | undefined): {
    items: string[];
    categories: string[];
  } {
    return {
      items: params?.eligible_items?.item_ids ?? [],
      categories: params?.eligible_items?.category_ids ?? [],
    };
  }

  /* ------------------------------ create ---------------------------- */

  async create(dto: CreatePromotionDto, user: AuthenticatedUserContext) {
    const userId = user.claims.sub;

    if (
      dto.valid_from &&
      dto.valid_to &&
      new Date(dto.valid_to) <= new Date(dto.valid_from)
    ) {
      throw unprocessable(
        'PRM_INVALID_PERIOD',
        'valid_to must be after valid_from.',
      );
    }

    const refs = this.paramsRefs(dto.params);

    return this.db().transaction(async (trx) => {
      const existing = await trx('prm_promotions')
        .withSchema(APP)
        .whereRaw('upper(code) = ?', [dto.code])
        .select<{ id: string }[]>('id')
        .first();

      if (existing) {
        throw conflict(
          'PRM_CODE_DUPLICATE',
          `A promotion with code ${dto.code} already exists.`,
        );
      }

      await this.assertRefs(trx, refs.items, refs.categories);

      const [row] = await trx('prm_promotions')
        .withSchema(APP)
        .insert({
          code: dto.code,
          name_ar: dto.name_ar,
          name_en: dto.name_en ?? null,
          description: dto.description ?? null,
          promo_type: dto.promo_type,
          valid_from: dto.valid_from ?? null,
          valid_to: dto.valid_to ?? null,
          priority: dto.priority ?? 100,
          exclusivity: dto.exclusivity ?? 'exclusive_global',
          stacking_group_code: dto.stacking_group_code ?? null,
          apply_on: dto.apply_on ?? 'order',
          stack_basis: dto.stack_basis ?? 'post_discount',
          requires_coupon: dto.requires_coupon ?? dto.promo_type === 'coupon',
          params: JSON.stringify(dto.params ?? {}),
          created_by: userId,
          updated_by: userId,
        })
        .returning<{ id: string; status: string; version_no: number }[]>([
          'id',
          'status',
          'version_no',
        ]);

      await this.compiler.refreshSnapshot(trx, row.id);
      await this.audit(trx, row.id, 'promotion', 'created', null, dto, userId);

      return { id: row.id, status: row.status, version_no: row.version_no };
    });
  }

  async update(
    id: string,
    dto: UpdatePromotionDto,
    user: AuthenticatedUserContext,
  ) {
    const userId = user.claims.sub;
    const refs = this.paramsRefs(dto.params);

    return this.db().transaction(async (trx) => {
      const row = await this.lockEditable(trx, id);

      await this.assertRefs(trx, refs.items, refs.categories);

      const patch: Record<string, unknown> = {};

      if (dto.name_ar !== undefined) patch.name_ar = dto.name_ar;
      if (dto.name_en !== undefined) patch.name_en = dto.name_en;
      if (dto.description !== undefined) patch.description = dto.description;
      if (dto.requires_coupon !== undefined)
        patch.requires_coupon = dto.requires_coupon;
      if (dto.apply_on !== undefined) patch.apply_on = dto.apply_on;

      if (dto.params !== undefined) {
        patch.params = JSON.stringify({ ...row.params, ...dto.params });
      }

      if (Object.keys(patch).length > 0) {
        await trx('prm_promotions').withSchema(APP).where({ id }).update(patch);
      }

      await this.afterEdit(trx, row, userId);
      await this.audit(trx, id, 'promotion', 'updated', null, dto, userId);

      const fresh = await this.requireRow(trx, id);

      return { id, updated_at: fresh.updated_at };
    });
  }

  /* a draft that never went anywhere is deleted; anything else is archived */
  async remove(id: string, user: AuthenticatedUserContext): Promise<void> {
    const userId = user.claims.sub;

    await this.db().transaction(async (trx) => {
      const row = await this.lockEditable(trx, id);
      const used = await trx('prm_applications')
        .withSchema(APP)
        .where({ promotion_id: id })
        .select<{ id: string }[]>('id')
        .first();
      const versioned = await trx('prm_promotion_versions')
        .withSchema(APP)
        .where({ promotion_id: id })
        .select<{ id: string }[]>('id')
        .first();

      await this.audit(
        trx,
        id,
        'promotion',
        'removed',
        { code: row.code },
        null,
        userId,
      );

      if (used || versioned) {
        await trx('prm_promotions').withSchema(APP).where({ id }).update({
          status: 'archived',
          updated_by: userId,
          updated_at: trx.fn.now(),
        });

        return;
      }

      await trx('prm_promotions').withSchema(APP).where({ id }).delete();
    });
  }

  /* --------------------------- new version -------------------------- */

  /* copies a promotion into the next version, as a draft (BR-PRM-02) */
  async cloneAsDraft(
    trx: Knex.Transaction,
    sourceId: string,
    userId: string,
  ): Promise<{ id: string; version_no: number }> {
    const source = await this.requireRow(trx, sourceId);
    const latest = await trx('prm_promotions')
      .withSchema(APP)
      .where({ code: source.code })
      .max<{ max: number }[]>('version_no as max')
      .first();
    const versionNo = Number(latest?.max ?? source.version_no) + 1;
    const [created] = await trx('prm_promotions')
      .withSchema(APP)
      .insert({
        code: source.code,
        version_no: versionNo,
        parent_promotion_id: source.id,
        name_ar: source.name_ar,
        name_en: source.name_en,
        description: source.description,
        promo_type: source.promo_type,
        status: 'draft',
        priority: source.priority,
        exclusivity: source.exclusivity,
        stacking_group_code: source.stacking_group_code,
        apply_on: source.apply_on,
        stack_basis: source.stack_basis,
        valid_from: source.valid_from,
        valid_to: source.valid_to,
        requires_coupon: source.requires_coupon,
        all_channels: source.all_channels,
        all_branches: source.all_branches,
        params: JSON.stringify(source.params),
        created_by: userId,
        updated_by: userId,
      })
      .returning<{ id: string }[]>('id');
    const newId = created.id;
    const copy = async (table: string, columns: string[]): Promise<void> => {
      const list = columns.join(', ');

      await trx.raw(
        `INSERT INTO ${APP}.${table} (promotion_id, ${list})
         SELECT ?, ${list} FROM ${APP}.${table} WHERE promotion_id = ?`,
        [newId, sourceId],
      );
    };

    await copy('prm_promotion_rules', [
      'rule_priority',
      'label',
      'conditions',
      'benefits',
    ]);
    await copy('prm_promotion_tiers', [
      'tier_no',
      'min_amount',
      'benefit_type',
      'value_numeric',
      'basis',
    ]);
    await copy('prm_promotion_channels', ['channel_code']);
    await copy('prm_promotion_branches', ['branch_id', 'scope_mode']);
    await copy('prm_promotion_customer_scopes', [
      'condition_type',
      'value_json',
    ]);
    await copy('prm_promotion_time_windows', [
      'day_of_week',
      'start_time',
      'end_time',
    ]);
    await copy('prm_promotion_excluded_dates', ['excluded_date', 'reason']);
    await copy('prm_promotion_limits', ['limit_type', 'limit_value']);

    const slots = await trx('prm_promotion_slots')
      .withSchema(APP)
      .where({ promotion_id: sourceId })
      .select<
        {
          id: string;
          slot_no: number;
          name_ar: string;
          name_en: string | null;
          required_qty: number;
          is_mandatory: boolean;
        }[]
      >('id', 'slot_no', 'name_ar', 'name_en', 'required_qty', 'is_mandatory');

    for (const slot of slots) {
      const [copyRow] = await trx('prm_promotion_slots')
        .withSchema(APP)
        .insert({
          promotion_id: newId,
          slot_no: slot.slot_no,
          name_ar: slot.name_ar,
          name_en: slot.name_en,
          required_qty: slot.required_qty,
          is_mandatory: slot.is_mandatory,
        })
        .returning<{ id: string }[]>('id');

      await trx.raw(
        `INSERT INTO ${APP}.prm_promotion_slot_items (slot_id, menu_item_id, upcharge)
         SELECT ?, menu_item_id, upcharge FROM ${APP}.prm_promotion_slot_items WHERE slot_id = ?`,
        [copyRow.id, slot.id],
      );
    }

    await this.compiler.refreshSnapshot(trx, newId);

    return { id: newId, version_no: versionNo };
  }

  async newVersion(id: string, user: AuthenticatedUserContext) {
    const userId = user.claims.sub;

    return this.db().transaction(async (trx) => {
      const source = await this.requireRow(trx, id);
      const open = await trx('prm_promotions')
        .withSchema(APP)
        .where({ code: source.code })
        .whereIn('status', [
          'draft',
          'pending_approval',
          'approved',
          'rejected',
        ])
        .select<{ id: string }[]>('id')
        .first();

      if (open) {
        throw conflict(
          'PRM_VERSION_IN_PROGRESS',
          'There is already a version of this promotion being prepared.',
        );
      }

      const created = await this.cloneAsDraft(trx, id, userId);

      await this.audit(
        trx,
        created.id,
        'promotion',
        'new_version',
        { from: id },
        created,
        userId,
      );

      return created;
    });
  }

  /* ------------------------------- rules ---------------------------- */

  async addRule(
    id: string,
    dto: CreateRuleDto,
    user: AuthenticatedUserContext,
  ) {
    return this.db().transaction(async (trx) => {
      const row = await this.lockEditable(trx, id);
      const count = await trx('prm_promotion_rules')
        .withSchema(APP)
        .where({ promotion_id: id })
        .count<{ count: string }[]>('id as count')
        .first();

      if (Number(count?.count ?? 0) >= 20) {
        throw unprocessable(
          'PRM_RULE_LIMIT',
          'A promotion can have at most 20 rules.',
        );
      }

      const [rule] = await trx('prm_promotion_rules')
        .withSchema(APP)
        .insert({
          promotion_id: id,
          label: dto.label ?? null,
          rule_priority: dto.rule_priority ?? Number(count?.count ?? 0) + 1,
          benefits: JSON.stringify([]),
        })
        .returning<{ id: string }[]>('id');

      await this.afterEdit(trx, row, user.claims.sub);

      return { rule_id: rule.id };
    });
  }

  async removeRule(
    id: string,
    ruleId: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    await this.db().transaction(async (trx) => {
      const row = await this.lockEditable(trx, id);
      const removed = await trx('prm_promotion_rules')
        .withSchema(APP)
        .where({ id: ruleId, promotion_id: id })
        .delete();

      if (removed === 0)
        throw notFound('PRM_RULE_NOT_FOUND', 'Rule was not found.');

      await this.afterEdit(trx, row, user.claims.sub);
    });
  }

  private async requireRule(
    trx: Knex.Transaction,
    id: string,
    ruleId: string,
  ): Promise<void> {
    const rule = await trx('prm_promotion_rules')
      .withSchema(APP)
      .where({ id: ruleId, promotion_id: id })
      .select<{ id: string }[]>('id')
      .first();

    if (!rule) throw notFound('PRM_RULE_NOT_FOUND', 'Rule was not found.');
  }

  async replaceConditions(
    id: string,
    ruleId: string,
    root: unknown,
    user: AuthenticatedUserContext,
  ) {
    const parsed = parseConditionTree(root ?? null);

    if (!parsed.ok)
      throw unprocessable('PRM_CONDITION_INVALID', parsed.message);

    if (parsed.node) {
      const issues = validateConditionTree(parsed.node);

      if (issues.length > 0)
        throw unprocessable(issues[0].code, issues[0].message);
    }

    return this.db().transaction(async (trx) => {
      const row = await this.lockEditable(trx, id);

      await this.requireRule(trx, id, ruleId);
      await trx('prm_promotion_rules')
        .withSchema(APP)
        .where({ id: ruleId })
        .update({
          conditions: parsed.node ? JSON.stringify(parsed.node) : null,
        });
      await this.afterEdit(trx, row, user.claims.sub);
      await this.audit(
        trx,
        id,
        'rule',
        'conditions_replaced',
        null,
        parsed.node,
        user.claims.sub,
      );

      return { rule_id: ruleId, nodes_count: countNodes(parsed.node) };
    });
  }

  private toBenefit(dto: BenefitDto): BenefitDef {
    return {
      benefit_type: dto.benefit_type as BenefitType,
      scope: (dto.scope ?? 'order') as BenefitDef['scope'],
      value_numeric: dto.value_numeric ?? '0',
      max_discount_amount: dto.max_discount_amount ?? null,
      max_applications_per_order: dto.max_applications_per_order ?? 1,
      target_items: dto.target_items ?? null,
      params: dto.params
        ? (JSON.parse(JSON.stringify(dto.params)) as BenefitDef['params'])
        : null,
    };
  }

  private validateBenefit(promoType: string, b: BenefitDef): void {
    if (!(ALLOWED_BENEFITS[promoType] ?? []).includes(b.benefit_type)) {
      throw unprocessable(
        'PRM_BENEFIT_NOT_ALLOWED',
        `A ${promoType} promotion cannot carry a ${b.benefit_type} benefit.`,
      );
    }

    const value = new Decimal(b.value_numeric);
    const hasTarget =
      (b.target_items?.item_ids ?? []).length > 0 ||
      (b.target_items?.category_ids ?? []).length > 0;
    const scopeSet = (
      s: { item_ids?: string[]; category_ids?: string[] } | undefined,
    ): boolean =>
      (s?.item_ids ?? []).length > 0 || (s?.category_ids ?? []).length > 0;

    switch (b.benefit_type) {
      case 'percentage_discount':
        if (value.lte(0) || value.gt(100)) {
          throw unprocessable(
            'PRM_PERCENT_OUT_OF_RANGE',
            'A percentage must be above 0 and at most 100.',
          );
        }

        break;
      case 'fixed_amount_discount':
        if (value.lte(0)) {
          throw unprocessable(
            'PRM_VALUE_INVALID',
            'The discount amount must be above 0.',
          );
        }

        break;
      case 'fixed_price':
        if (!hasTarget) {
          throw unprocessable(
            'PRM_TARGET_REQUIRED',
            'A fixed price needs the items or categories it applies to.',
          );
        }

        break;
      case 'free_item':
        if (
          !(b.target_items?.item_ids ?? []).length &&
          !(b.target_items?.category_ids ?? []).length
        ) {
          throw unprocessable(
            'PRM_TARGET_REQUIRED',
            'A free item needs the item it gives.',
          );
        }

        break;
      case 'bogo':
        if (
          !b.params ||
          (b.params.buy_qty ?? 0) < 1 ||
          (b.params.get_qty ?? 0) < 1
        ) {
          throw unprocessable(
            'PRM_BOGO_INVALID',
            'BOGO needs buy_qty and get_qty.',
          );
        }

        if (!scopeSet(b.params.buy_scope)) {
          throw unprocessable('PRM_TARGET_REQUIRED', 'BOGO needs a buy_scope.');
        }

        if (b.params.get_discount_percent !== undefined) {
          const pct = new Decimal(b.params.get_discount_percent);

          if (pct.lte(0) || pct.gt(100)) {
            throw unprocessable(
              'PRM_PERCENT_OUT_OF_RANGE',
              'get_discount_percent must be above 0 and at most 100.',
            );
          }
        }

        break;
      case 'cross_item':
        if (
          !scopeSet(b.params?.trigger_scope) ||
          !scopeSet(b.params?.grant_scope)
        ) {
          throw unprocessable(
            'PRM_TARGET_REQUIRED',
            'A conditional item offer needs trigger_scope and grant_scope.',
          );
        }

        if (value.lte(0) || value.gt(100)) {
          throw unprocessable(
            'PRM_PERCENT_OUT_OF_RANGE',
            'The discount on the granted item must be above 0 and at most 100.',
          );
        }

        break;
      case 'second_item_discount':
        if (value.lte(0) || value.gt(100)) {
          throw unprocessable(
            'PRM_PERCENT_OUT_OF_RANGE',
            'The percentage must be above 0 and at most 100.',
          );
        }

        if (
          (b.params?.discounted_qty_per_group ?? 1) >=
          (b.params?.group_size ?? 2)
        ) {
          throw unprocessable(
            'PRM_VALUE_INVALID',
            'discounted_qty_per_group must be below group_size.',
          );
        }

        break;
      case 'points_multiplier':
        if (value.lt(1) || value.gt(10)) {
          throw unprocessable(
            'PRM_VALUE_INVALID',
            'The points multiplier must be between 1 and 10.',
          );
        }

        break;
      case 'bonus_points':
        if (value.lte(0)) {
          throw unprocessable(
            'PRM_VALUE_INVALID',
            'Bonus points must be above 0.',
          );
        }

        break;
      default:
        break;
    }

    if (
      b.max_discount_amount !== null &&
      new Decimal(b.max_discount_amount).lte(0)
    ) {
      throw unprocessable(
        'PRM_VALUE_INVALID',
        'max_discount_amount must be above 0.',
      );
    }
  }

  async replaceBenefits(
    id: string,
    ruleId: string,
    dto: ReplaceBenefitsDto,
    user: AuthenticatedUserContext,
  ) {
    const benefits = dto.benefits.map((b) => this.toBenefit(b));

    return this.db().transaction(async (trx) => {
      const row = await this.lockEditable(trx, id);

      await this.requireRule(trx, id, ruleId);

      const itemIds: string[] = [];
      const categoryIds: string[] = [];

      for (const benefit of benefits) {
        this.validateBenefit(row.promo_type, benefit);

        for (const target of [
          benefit.target_items,
          benefit.params?.buy_scope,
          benefit.params?.get_scope,
          benefit.params?.trigger_scope,
          benefit.params?.grant_scope,
        ]) {
          itemIds.push(...(target?.item_ids ?? []));
          categoryIds.push(...(target?.category_ids ?? []));
        }
      }

      await this.assertRefs(trx, itemIds, categoryIds);
      await trx('prm_promotion_rules')
        .withSchema(APP)
        .where({ id: ruleId })
        .update({ benefits: JSON.stringify(benefits) });
      await this.afterEdit(trx, row, user.claims.sub);
      await this.audit(
        trx,
        id,
        'rule',
        'benefits_replaced',
        null,
        benefits,
        user.claims.sub,
      );

      return { rule_id: ruleId, benefits_count: benefits.length };
    });
  }

  /* ---------------------- schedule / scope / limits ------------------ */

  async replaceSchedule(
    id: string,
    dto: ReplaceScheduleDto,
    user: AuthenticatedUserContext,
  ) {
    return this.db().transaction(async (trx) => {
      const row = await this.lockEditable(trx, id);
      const from =
        dto.valid_from === undefined
          ? row.valid_from
          : dto.valid_from
            ? new Date(dto.valid_from)
            : null;
      const to =
        dto.valid_to === undefined
          ? row.valid_to
          : dto.valid_to
            ? new Date(dto.valid_to)
            : null;

      if (from && to && to <= from) {
        throw unprocessable(
          'PRM_INVALID_PERIOD',
          'valid_to must be after valid_from.',
        );
      }

      await trx('prm_promotions')
        .withSchema(APP)
        .where({ id })
        .update({ valid_from: from, valid_to: to });

      if (dto.windows !== undefined) {
        await trx('prm_promotion_time_windows')
          .withSchema(APP)
          .where({ promotion_id: id })
          .delete();

        if (dto.windows.length > 0) {
          await trx('prm_promotion_time_windows')
            .withSchema(APP)
            .insert(
              dto.windows.map((w) => ({
                promotion_id: id,
                day_of_week: w.day_of_week,
                start_time: w.start,
                end_time: w.end,
              })),
            );
        }
      }

      if (dto.excluded_dates !== undefined) {
        await trx('prm_promotion_excluded_dates')
          .withSchema(APP)
          .where({ promotion_id: id })
          .delete();

        const unique = new Map(
          dto.excluded_dates.map((d) => [d.date, d.reason ?? null]),
        );

        if (unique.size > 0) {
          await trx('prm_promotion_excluded_dates')
            .withSchema(APP)
            .insert(
              [...unique.entries()].map(([date, reason]) => ({
                promotion_id: id,
                excluded_date: date,
                reason,
              })),
            );
        }
      }

      await this.afterEdit(trx, row, user.claims.sub);
      await this.audit(
        trx,
        id,
        'promotion',
        'schedule_replaced',
        null,
        dto,
        user.claims.sub,
      );

      return { id };
    });
  }

  async replaceScope(
    id: string,
    dto: ReplaceScopeDto,
    user: AuthenticatedUserContext,
  ) {
    const include = [...new Set(dto.branch_ids ?? [])];
    const exclude = [...new Set(dto.excluded_branch_ids ?? [])];

    if (include.some((b) => exclude.includes(b))) {
      throw unprocessable(
        'PRM_SCOPE_INVALID',
        'A branch cannot be both included and excluded.',
      );
    }

    return this.db().transaction(async (trx) => {
      const row = await this.lockEditable(trx, id);

      await this.assertBranches(trx, [...include, ...exclude]);
      await trx('prm_promotions')
        .withSchema(APP)
        .where({ id })
        .update({
          all_channels: dto.all_channels ?? false,
          all_branches: dto.all_branches ?? false,
        });
      await trx('prm_promotion_channels')
        .withSchema(APP)
        .where({ promotion_id: id })
        .delete();
      await trx('prm_promotion_branches')
        .withSchema(APP)
        .where({ promotion_id: id })
        .delete();

      const channels = [...new Set(dto.channels ?? [])];

      if (channels.length > 0) {
        await trx('prm_promotion_channels')
          .withSchema(APP)
          .insert(channels.map((c) => ({ promotion_id: id, channel_code: c })));
      }

      const branchRows = [
        ...include.map((b) => ({
          promotion_id: id,
          branch_id: b,
          scope_mode: 'include',
        })),
        ...exclude.map((b) => ({
          promotion_id: id,
          branch_id: b,
          scope_mode: 'exclude',
        })),
      ];

      if (branchRows.length > 0) {
        await trx('prm_promotion_branches').withSchema(APP).insert(branchRows);
      }

      await this.afterEdit(trx, row, user.claims.sub);
      await this.audit(
        trx,
        id,
        'promotion',
        'scope_replaced',
        null,
        dto,
        user.claims.sub,
      );

      return {
        id,
        branches_count: include.length,
        channels_count: channels.length,
      };
    });
  }

  async replaceCustomerScope(
    id: string,
    dto: ReplaceCustomerScopeDto,
    user: AuthenticatedUserContext,
  ) {
    for (const scope of dto.scopes) {
      const v: unknown = scope.value;

      if (scope.condition_type === 'is_first_order') {
        if (typeof v !== 'boolean') {
          throw unprocessable(
            'PRM_SCOPE_INVALID',
            'is_first_order needs true or false.',
          );
        }
      } else if (
        scope.condition_type === 'has_birthday_within_days' ||
        scope.condition_type === 'lifetime_spend_gte'
      ) {
        if (typeof v !== 'number' || v < 0) {
          throw unprocessable(
            'PRM_SCOPE_INVALID',
            `${scope.condition_type} needs a number.`,
          );
        }
      } else if (
        !Array.isArray(v) ||
        v.length === 0 ||
        v.some((x) => typeof x !== 'string')
      ) {
        throw unprocessable(
          'PRM_SCOPE_INVALID',
          `${scope.condition_type} needs a list of ids.`,
        );
      }
    }

    return this.db().transaction(async (trx) => {
      const row = await this.lockEditable(trx, id);

      await trx('prm_promotion_customer_scopes')
        .withSchema(APP)
        .where({ promotion_id: id })
        .delete();

      if (dto.scopes.length > 0) {
        await trx('prm_promotion_customer_scopes')
          .withSchema(APP)
          .insert(
            dto.scopes.map((s) => ({
              promotion_id: id,
              condition_type: s.condition_type,
              value_json: JSON.stringify(s.value),
            })),
          );
      }

      await this.afterEdit(trx, row, user.claims.sub);

      return { id, scopes_count: dto.scopes.length };
    });
  }

  async replaceLimits(
    id: string,
    dto: ReplaceLimitsDto,
    user: AuthenticatedUserContext,
  ) {
    const seen = new Set<string>();

    for (const limit of dto.limits) {
      if (seen.has(limit.limit_type)) {
        throw unprocessable(
          'PRM_LIMIT_DUPLICATE',
          `Limit ${limit.limit_type} is given twice.`,
        );
      }

      seen.add(limit.limit_type);

      if (
        new Decimal(limit.limit_value).lte(0) &&
        !limit.limit_type.startsWith('min_')
      ) {
        throw unprocessable(
          'PRM_VALUE_INVALID',
          `Limit ${limit.limit_type} must be above 0.`,
        );
      }
    }

    return this.db().transaction(async (trx) => {
      const row = await this.lockEditable(trx, id);

      await trx('prm_promotion_limits')
        .withSchema(APP)
        .where({ promotion_id: id })
        .delete();

      if (dto.limits.length > 0) {
        await trx('prm_promotion_limits')
          .withSchema(APP)
          .insert(
            dto.limits.map((l) => ({
              promotion_id: id,
              limit_type: l.limit_type,
              limit_value: l.limit_value,
            })),
          );
      }

      await trx('prm_promotions')
        .withSchema(APP)
        .where({ id })
        .update({
          params: JSON.stringify({
            ...row.params,
            no_limits_confirmed: dto.no_limits_confirmed === true,
          }),
        });
      await this.afterEdit(trx, row, user.claims.sub);

      return { id, limits_count: dto.limits.length };
    });
  }

  async replaceTiers(
    id: string,
    dto: ReplaceTiersDto,
    user: AuthenticatedUserContext,
  ) {
    const sorted = [...dto.tiers].sort((a, b) => a.tier_no - b.tier_no);

    sorted.forEach((tier, index) => {
      if (index === 0) return;

      const prev = sorted[index - 1];

      if (
        tier.tier_no === prev.tier_no ||
        new Decimal(tier.min_amount).lte(prev.min_amount)
      ) {
        throw unprocessable(
          'PRM_TIER_OVERLAP',
          'Tiers must go up: each tier needs a higher minimum amount than the one before.',
        );
      }
    });

    for (const tier of sorted) {
      const value = new Decimal(tier.value_numeric ?? '0');

      if (
        tier.benefit_type === 'percentage_discount' &&
        (value.lte(0) || value.gt(100))
      ) {
        throw unprocessable(
          'PRM_PERCENT_OUT_OF_RANGE',
          'A tier percentage must be above 0 and at most 100.',
        );
      }

      if (tier.benefit_type === 'fixed_amount_discount' && value.lte(0)) {
        throw unprocessable(
          'PRM_VALUE_INVALID',
          'A tier amount must be above 0.',
        );
      }
    }

    return this.db().transaction(async (trx) => {
      const row = await this.lockEditable(trx, id);

      if (row.promo_type !== 'tiered_discount') {
        throw unprocessable(
          'PRM_TYPE_MISMATCH',
          'Tiers belong to a tiered_discount promotion.',
        );
      }

      await trx('prm_promotion_tiers')
        .withSchema(APP)
        .where({ promotion_id: id })
        .delete();
      await trx('prm_promotion_tiers')
        .withSchema(APP)
        .insert(
          sorted.map((t) => ({
            promotion_id: id,
            tier_no: t.tier_no,
            min_amount: t.min_amount,
            benefit_type: t.benefit_type,
            value_numeric: t.value_numeric ?? '0',
            basis: t.basis ?? 'subtotal',
          })),
        );
      await this.afterEdit(trx, row, user.claims.sub);

      return { id, tiers_count: sorted.length };
    });
  }

  async replaceStacking(
    id: string,
    dto: ReplaceStackingDto,
    user: AuthenticatedUserContext,
  ) {
    return this.db().transaction(async (trx) => {
      const row = await this.lockEditable(trx, id);

      if (
        dto.exclusivity === 'exclusive_in_group' &&
        !dto.stacking_group_code
      ) {
        throw unprocessable(
          'PRM_STACKING_INVALID',
          'exclusive_in_group needs a stacking_group_code.',
        );
      }

      await trx('prm_promotions')
        .withSchema(APP)
        .where({ id })
        .update({
          priority: dto.priority,
          exclusivity: dto.exclusivity,
          stacking_group_code: dto.stacking_group_code ?? null,
          stack_basis: dto.stack_basis ?? row.stack_basis,
        });
      await this.afterEdit(trx, row, user.claims.sub);
      await this.audit(
        trx,
        id,
        'promotion',
        'stacking_changed',
        null,
        dto,
        user.claims.sub,
      );

      return { id };
    });
  }

  async replaceSlots(
    id: string,
    dto: ReplaceSlotsDto,
    user: AuthenticatedUserContext,
  ) {
    const numbers = new Set(dto.slots.map((s) => s.slot_no));

    if (numbers.size !== dto.slots.length) {
      throw unprocessable('PRM_SLOT_DUPLICATE', 'Slot numbers must be unique.');
    }

    return this.db().transaction(async (trx) => {
      const row = await this.lockEditable(trx, id);

      if (row.promo_type !== 'combo' && row.promo_type !== 'bundle') {
        throw unprocessable(
          'PRM_TYPE_MISMATCH',
          'Slots belong to a combo or bundle promotion.',
        );
      }

      if (
        row.promo_type === 'bundle' &&
        dto.slots.some((s) => s.items.length !== 1)
      ) {
        throw unprocessable(
          'PRM_BUNDLE_SLOT_INVALID',
          'Each bundle slot holds exactly one item.',
        );
      }

      await this.assertRefs(
        trx,
        dto.slots.flatMap((s) => s.items.map((i) => i.menu_item_id)),
        [],
      );
      await trx('prm_promotion_slots')
        .withSchema(APP)
        .where({ promotion_id: id })
        .delete();

      for (const slot of dto.slots) {
        const [created] = await trx('prm_promotion_slots')
          .withSchema(APP)
          .insert({
            promotion_id: id,
            slot_no: slot.slot_no,
            name_ar: slot.name_ar,
            name_en: slot.name_en ?? null,
            required_qty: slot.required_qty,
            is_mandatory: slot.is_mandatory ?? true,
          })
          .returning<{ id: string }[]>('id');
        const items = new Map(
          slot.items.map((i) => [i.menu_item_id, i.upcharge ?? '0']),
        );

        await trx('prm_promotion_slot_items')
          .withSchema(APP)
          .insert(
            [...items.entries()].map(([itemId, upcharge]) => ({
              slot_id: created.id,
              menu_item_id: itemId,
              upcharge,
            })),
          );
      }

      await this.afterEdit(trx, row, user.claims.sub);

      return { id, slots_count: dto.slots.length };
    });
  }

  /* ----------------------------- conflicts -------------------------- */

  async listConflicts() {
    const items = await this.db()('prm_promotion_conflicts')
      .withSchema(APP)
      .orderBy([{ column: 'promotion_code' }, { column: 'conflicting_code' }])
      .select<
        {
          promotion_code: string;
          conflicting_code: string;
          resolution: string;
          created_at: Date;
        }[]
      >('promotion_code', 'conflicting_code', 'resolution', 'created_at');

    return { items };
  }

  async replaceConflicts(
    dto: ReplaceConflictsDto,
    user: AuthenticatedUserContext,
  ) {
    const seen = new Set<string>();

    for (const pair of dto.pairs) {
      if (pair.promotion_code === pair.conflicting_code) {
        throw unprocessable(
          'PRM_CONFLICT_INVALID',
          'A promotion cannot conflict with itself.',
        );
      }

      const key = [pair.promotion_code, pair.conflicting_code].sort().join('|');

      if (seen.has(key)) {
        throw unprocessable(
          'PRM_CONFLICT_INVALID',
          `The pair ${key} is given twice.`,
        );
      }

      seen.add(key);
    }

    return this.db().transaction(async (trx) => {
      const codes = [
        ...new Set(
          dto.pairs.flatMap((p) => [p.promotion_code, p.conflicting_code]),
        ),
      ];

      if (codes.length > 0) {
        const found = await trx('prm_promotions')
          .withSchema(APP)
          .whereIn('code', codes)
          .distinct<{ code: string }[]>('code');

        if (found.length !== codes.length) {
          throw unprocessable(
            'PRM_PROMOTION_NOT_FOUND',
            'One of the promotion codes does not exist.',
          );
        }
      }

      await trx('prm_promotion_conflicts').withSchema(APP).delete();

      if (dto.pairs.length > 0) {
        await trx('prm_promotion_conflicts')
          .withSchema(APP)
          .insert(
            dto.pairs.map((p) => ({
              promotion_code: p.promotion_code,
              conflicting_code: p.conflicting_code,
              resolution: p.resolution,
              created_by: user.claims.sub,
            })),
          );
      }

      await this.compiler.bumpRuleset(trx);
      await this.audit(
        trx,
        null,
        'conflicts',
        'replaced',
        null,
        dto.pairs,
        user.claims.sub,
      );

      return { pairs_count: dto.pairs.length };
    });
  }

  async definition(id: string): Promise<PromoDef> {
    const def = await this.compiler.compile(this.db(), id);

    if (!def)
      throw notFound('PRM_PROMOTION_NOT_FOUND', 'Promotion was not found.');

    return def;
  }
}

function countNodes(node: unknown): number {
  if (node === null || typeof node !== 'object') return 0;

  const n = node as { children?: unknown[] };

  if (!Array.isArray(n.children)) return 1;

  return 1 + n.children.reduce<number>((sum, c) => sum + countNodes(c), 0);
}
