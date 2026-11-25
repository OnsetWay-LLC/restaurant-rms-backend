import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { APP, iso } from './promotions.common';
import type { Db, PromotionRow } from './promotions.common';
import type {
  BenefitDef,
  ConditionNode,
  ConflictResolution,
  CustomerScopeDef,
  ExclusivityMode,
  LimitDef,
  PromoDef,
  PromoType,
  RuleDef,
  SlotDef,
  TierDef,
} from './engine/engine.types';

export interface RuleRow {
  id: string;
  rule_priority: number;
  label: string | null;
  conditions: ConditionNode | null;
  benefits: BenefitDef[];
}

export interface TierRow {
  tier_no: number;
  min_amount: string;
  benefit_type: TierDef['benefit_type'];
  value_numeric: string;
  basis: TierDef['basis'];
}

export interface BranchRow {
  branch_id: string;
  scope_mode: 'include' | 'exclude';
}

export interface WindowRow {
  day_of_week: number;
  start_time: string;
  end_time: string;
}

export interface CustomerScopeRow {
  condition_type: CustomerScopeDef['type'];
  value_json: CustomerScopeDef['value'];
}

export interface SlotRow {
  id: string;
  slot_no: number;
  name_ar: string;
  name_en: string | null;
  required_qty: number;
  is_mandatory: boolean;
}

export interface SlotItemRow {
  slot_id: string;
  menu_item_id: string;
  upcharge: string;
}

export interface ConflictRow {
  promotion_code: string;
  conflicting_code: string;
  resolution: ConflictResolution;
}

/*
 * Turns the editable rows of a promotion (rules, scopes, windows, limits,
 * slots...) into one PromoDef — the "rule snapshot" the engine runs on
 * (FR-PRM-001). The snapshot is stored on the promotion on every save and
 * frozen into prm_promotion_versions when it is approved.
 */
@Injectable()
export class PromotionCompilerService {
  async compile(db: Db, promotionId: string): Promise<PromoDef | null> {
    const row = await db('prm_promotions')
      .withSchema(APP)
      .where({ id: promotionId })
      .select<PromotionRow[]>('*')
      .first();

    if (!row) return null;

    const [
      rules,
      tiers,
      channels,
      branches,
      windows,
      dates,
      scopes,
      limits,
      slots,
    ] = await Promise.all([
      db('prm_promotion_rules')
        .withSchema(APP)
        .where({ promotion_id: promotionId })
        .orderBy([{ column: 'rule_priority' }, { column: 'id' }])
        .select<RuleRow[]>(
          'id',
          'rule_priority',
          'label',
          'conditions',
          'benefits',
        ),
      db('prm_promotion_tiers')
        .withSchema(APP)
        .where({ promotion_id: promotionId })
        .orderBy('tier_no')
        .select<TierRow[]>(
          'tier_no',
          'min_amount',
          'benefit_type',
          'value_numeric',
          'basis',
        ),
      db('prm_promotion_channels')
        .withSchema(APP)
        .where({ promotion_id: promotionId })
        .orderBy('channel_code')
        .select<{ channel_code: string }[]>('channel_code'),
      db('prm_promotion_branches')
        .withSchema(APP)
        .where({ promotion_id: promotionId })
        .orderBy('branch_id')
        .select<BranchRow[]>('branch_id', 'scope_mode'),
      db('prm_promotion_time_windows')
        .withSchema(APP)
        .where({ promotion_id: promotionId })
        .orderBy([{ column: 'day_of_week' }, { column: 'start_time' }])
        .select<WindowRow[]>(
          'day_of_week',
          db.raw("to_char(start_time, 'HH24:MI') AS start_time"),
          db.raw("to_char(end_time, 'HH24:MI') AS end_time"),
        ),
      db('prm_promotion_excluded_dates')
        .withSchema(APP)
        .where({ promotion_id: promotionId })
        .orderBy('excluded_date')
        .select<{ excluded_date: string }[]>('excluded_date'),
      db('prm_promotion_customer_scopes')
        .withSchema(APP)
        .where({ promotion_id: promotionId })
        .orderBy('id')
        .select<CustomerScopeRow[]>('condition_type', 'value_json'),
      db('prm_promotion_limits')
        .withSchema(APP)
        .where({ promotion_id: promotionId })
        .orderBy('limit_type')
        .select<LimitDef[]>('limit_type', 'limit_value'),
      db('prm_promotion_slots')
        .withSchema(APP)
        .where({ promotion_id: promotionId })
        .orderBy('slot_no')
        .select<SlotRow[]>(
          'id',
          'slot_no',
          'name_ar',
          'name_en',
          'required_qty',
          'is_mandatory',
        ),
    ]);

    const slotItems =
      slots.length === 0
        ? []
        : await db('prm_promotion_slot_items')
            .withSchema(APP)
            .whereIn(
              'slot_id',
              slots.map((s) => s.id),
            )
            .orderBy('menu_item_id')
            .select<SlotItemRow[]>('slot_id', 'menu_item_id', 'upcharge');

    const slotDefs: SlotDef[] = slots.map((slot) => ({
      slot_no: slot.slot_no,
      name_ar: slot.name_ar,
      name_en: slot.name_en,
      required_qty: slot.required_qty,
      is_mandatory: slot.is_mandatory,
      items: slotItems
        .filter((i) => i.slot_id === slot.id)
        .map((i) => ({ item_id: i.menu_item_id, upcharge: i.upcharge })),
    }));
    const ruleDefs: RuleDef[] = rules.map((r) => ({
      id: r.id,
      rule_priority: r.rule_priority,
      label: r.label,
      conditions: r.conditions,
      benefits: r.benefits,
    }));

    return {
      id: row.id,
      code: row.code,
      version_no: row.version_no,
      name_ar: row.name_ar,
      name_en: row.name_en,
      promo_type: row.promo_type as PromoType,
      status: row.status,
      priority: row.priority,
      exclusivity: row.exclusivity as ExclusivityMode,
      stacking_group_code: row.stacking_group_code,
      apply_on: row.apply_on === 'item' ? 'item' : 'order',
      stack_basis:
        row.stack_basis === 'original' ? 'original' : 'post_discount',
      valid_from: iso(row.valid_from),
      valid_to: iso(row.valid_to),
      created_at: row.created_at.toISOString(),
      requires_coupon: row.requires_coupon,
      params: row.params,
      rules: ruleDefs,
      tiers: tiers.map((t) => ({ ...t })),
      slots: slotDefs,
      all_channels: row.all_channels,
      channels: channels.map((c) => c.channel_code),
      all_branches: row.all_branches,
      branch_ids: branches
        .filter((b) => b.scope_mode === 'include')
        .map((b) => b.branch_id),
      excluded_branch_ids: branches
        .filter((b) => b.scope_mode === 'exclude')
        .map((b) => b.branch_id),
      windows: windows.map((w) => ({
        day_of_week: w.day_of_week,
        start: w.start_time,
        end: w.end_time,
      })),
      excluded_dates: dates.map((d) => d.excluded_date),
      customer_scopes: scopes.map((s) => ({
        type: s.condition_type,
        value: s.value_json,
      })),
      limits,
      conflicts: [],
    };
  }

  /* the engine gets the conflict matrix as promotion ids of active rows */
  async attachConflicts(db: Db, defs: PromoDef[]): Promise<PromoDef[]> {
    if (defs.length < 2) return defs;

    const codes = defs.map((d) => d.code);
    const rows = await db('prm_promotion_conflicts')
      .withSchema(APP)
      .whereIn('promotion_code', codes)
      .whereIn('conflicting_code', codes)
      .select<ConflictRow[]>(
        'promotion_code',
        'conflicting_code',
        'resolution',
      );
    const idByCode = new Map(defs.map((d) => [d.code, d.id]));

    return defs.map((def) => ({
      ...def,
      conflicts: rows
        .filter(
          (r) =>
            r.promotion_code === def.code || r.conflicting_code === def.code,
        )
        .map((r) => {
          const other =
            r.promotion_code === def.code
              ? r.conflicting_code
              : r.promotion_code;

          return {
            promotion_id: idByCode.get(other) ?? '',
            resolution: r.resolution,
          };
        })
        .filter((c) => c.promotion_id !== ''),
    }));
  }

  /* the promotions the engine runs on: active rows from their stored snapshot */
  async loadActive(db: Db): Promise<PromoDef[]> {
    const rows = await db('prm_promotions')
      .withSchema(APP)
      .where({ status: 'active' })
      .orderBy('id')
      .select<{ id: string; ruleset_snapshot: PromoDef | null }[]>(
        'id',
        'ruleset_snapshot',
      );
    const defs: PromoDef[] = [];

    for (const row of rows) {
      if (row.ruleset_snapshot) {
        defs.push({ ...row.ruleset_snapshot, id: row.id, status: 'active' });
      } else {
        const compiled = await this.compile(db, row.id);

        if (compiled) defs.push(compiled);
      }
    }

    return this.attachConflicts(db, defs);
  }

  async currentRulesetVersion(db: Db): Promise<string> {
    const row = await db('prm_ruleset_state')
      .withSchema(APP)
      .where({ id: 1 })
      .select<{ version: string }[]>('version')
      .first();

    return `rs_${row?.version ?? '1'}`;
  }

  /* any change the devices must hear about (publish, pause, expire...) */
  async bumpRuleset(db: Db): Promise<string> {
    const rows = await db('prm_ruleset_state')
      .withSchema(APP)
      .where({ id: 1 })
      .update({ version: db.raw('version + 1'), updated_at: db.fn.now() })
      .returning<{ version: string }[]>('version');

    return `rs_${rows[0]?.version ?? '1'}`;
  }

  /* recompile after any edit so the stored snapshot never drifts */
  async refreshSnapshot(db: Db, promotionId: string): Promise<PromoDef | null> {
    const def = await this.compile(db, promotionId);

    if (!def) return null;

    const version = await this.currentRulesetVersion(db);

    await db('prm_promotions')
      .withSchema(APP)
      .where({ id: promotionId })
      .update({
        ruleset_snapshot: JSON.stringify(def),
        ruleset_version: version,
        updated_at: db.fn.now(),
      });

    return def;
  }

  checksum(def: PromoDef): string {
    return createHash('sha256').update(stable(def)).digest('hex');
  }
}

/* JSON with sorted keys, so the same definition always hashes the same */
function stable(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((v) => stable(v)).join(',')}]`;
  }

  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;

    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(obj[k])}`)
      .join(',')}}`;
  }

  return JSON.stringify(value);
}
