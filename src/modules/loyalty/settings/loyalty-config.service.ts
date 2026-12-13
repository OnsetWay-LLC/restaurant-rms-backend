import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { LoyaltyAccountingService } from '../accounting/loyalty-accounting.service';
import { writeAudit } from '../common/loyalty-util';
import type {
  SetCategoryRateDto,
  UpdateCategoryRateDto,
  UpdateLoyaltySettingsDto,
} from '../dto/loyalty.dto';
import { LOYALTY_APP as APP } from '../loyalty.types';
import type { RuleSettings } from '../loyalty.types';

import { LoyaltySettingsService } from './loyalty-settings.service';

export interface CategoryRateRow {
  id: string;
  category_id: string;
  earn_rate: string;
  is_active: boolean;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

const RULE_FIELDS = [
  'earn_rate',
  'points_per_unit',
  'redeem_multiple',
  'min_redeem_points',
  'max_redeem_pct',
  'expiry_months',
  'reminder_days',
  'daily_cross_branch_cap',
  'manager_adjust_cap',
  'commission_on_redeemed_items',
  'staff_participation',
  'same_day_alert_threshold',
] as const;

/*
 * LOY — the owner's side of the program: the rules (effective-dated, never
 * rewritten — a change is a new history row), what is chosen once, branch
 * activation (blocked until the system accounts exist), category earn
 * rates and the tier multipliers. Every change is audited.
 */
@Injectable()
export class LoyaltyConfigService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: LoyaltySettingsService,
    private readonly accounting: LoyaltyAccountingService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async get() {
    const current = await this.settings.current();
    const upcoming = await this.settings.upcoming();

    return { current, upcoming, locked: Boolean(current.locked_at) };
  }

  async update(dto: UpdateLoyaltySettingsDto, user: AuthenticatedUserContext) {
    const result = await this.db().transaction(async (trx) => {
      /* one writer at a time */
      await trx('loy_settings')
        .withSchema(APP)
        .where({ id: 1 })
        .forUpdate()
        .select('id');

      const core = await this.settings.current(trx);
      const now = await trx.raw<{ rows: { t: Date }[] }>('SELECT now() AS t');
      const dbNow = now.rows[0].t;
      const requested = dto.effective_from
        ? new Date(dto.effective_from)
        : dbNow;

      if (Number.isNaN(requested.getTime())) {
        throw new UnprocessableEntityException({
          code: 'LOY_EFFECTIVE_DATE_INVALID',
          message: 'effective_from is not a valid date.',
        });
      }

      /* a minute of tolerance for the client clock; the row never starts in the past */
      if (requested.getTime() < dbNow.getTime() - 60_000) {
        throw new UnprocessableEntityException({
          code: 'LOY_EFFECTIVE_DATE_PAST',
          message: 'The new rules cannot start in the past.',
        });
      }

      const effectiveFrom =
        requested.getTime() < dbNow.getTime() ? dbNow : requested;
      const pending = await this.settings.upcoming(trx);

      if (pending.length > 0) {
        throw new ConflictException({
          code: 'LOY_SETTINGS_CHANGE_PENDING',
          message: 'A scheduled change already exists. Cancel it first.',
          pending_id: pending[0].id,
          effective_from: pending[0].effective_from,
        });
      }

      const touchesRules = RULE_FIELDS.some(
        (field) => dto[field] !== undefined,
      );
      const touchesCore =
        dto.balance_scope !== undefined ||
        dto.accounting_method !== undefined ||
        dto.gc_min_validity_months !== undefined ||
        dto.gc_breakage_enabled !== undefined ||
        dto.gc_cash_refund_threshold !== undefined;

      if (!touchesRules && !touchesCore) {
        throw new UnprocessableEntityException({
          code: 'LOY_NOTHING_TO_CHANGE',
          message: 'No setting was given.',
        });
      }

      if (dto.earn_rate !== undefined) {
        const rate = new Decimal(dto.earn_rate);

        if (rate.lt(0) || rate.gt(10)) {
          throw new UnprocessableEntityException({
            code: 'LOY_EARN_RATE_OUT_OF_RANGE',
            message: 'The earn rate must be between 0 and 10.',
          });
        }
      }

      if (dto.max_redeem_pct !== undefined) {
        const pct = new Decimal(dto.max_redeem_pct);

        if (pct.lte(0) || pct.gt(100)) {
          throw new UnprocessableEntityException({
            code: 'LOY_MAX_PCT_OUT_OF_RANGE',
            message:
              'The maximum redemption share must be above 0 and at most 100.',
          });
        }
      }

      const scopeChange =
        dto.balance_scope !== undefined &&
        dto.balance_scope !== core.balance_scope;
      const methodChange =
        dto.accounting_method !== undefined &&
        dto.accounting_method !== core.accounting_method;

      if ((scopeChange || methodChange) && core.locked_at) {
        throw new ConflictException({
          code: 'LOY_SETTING_LOCKED',
          message:
            'The balance scope and the accounting method are chosen once and locked after the first point transaction.',
          locked_at: core.locked_at,
        });
      }

      if (methodChange) {
        const enabled = await trx('loy_branch_programs')
          .withSchema(APP)
          .where({ enabled: true })
          .select<{ branch_id: string }[]>('branch_id');

        for (const branch of enabled) {
          const missing = await this.accounting.missingMappings(
            trx,
            branch.branch_id,
            dto.accounting_method as 'deferred' | 'simple',
          );

          if (missing.length > 0) {
            throw new UnprocessableEntityException({
              code: 'LOY_ACCOUNTS_NOT_MAPPED',
              message:
                'An enabled branch lacks the accounts the new method needs.',
              branch_id: branch.branch_id,
              missing,
            });
          }
        }
      }

      const base = await this.settings.current(trx, effectiveFrom);
      const patch: Record<string, unknown> = {};

      for (const field of RULE_FIELDS) {
        const value = dto[field];

        patch[field] = value === undefined ? base[field] : value;
      }

      if (touchesRules) {
        const inserted = await trx.raw<{ rows: { id: string }[] }>(
          `INSERT INTO ${APP}.loy_settings_history
             (effective_from, earn_rate, points_per_unit, redeem_multiple,
              min_redeem_points, max_redeem_pct, expiry_months, reminder_days,
              daily_cross_branch_cap, manager_adjust_cap,
              commission_on_redeemed_items, staff_participation,
              same_day_alert_threshold, reason, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (effective_from) DO NOTHING
           RETURNING id`,
          [
            effectiveFrom,
            patch.earn_rate,
            patch.points_per_unit,
            patch.redeem_multiple,
            patch.min_redeem_points,
            patch.max_redeem_pct,
            patch.expiry_months,
            patch.reminder_days,
            patch.daily_cross_branch_cap,
            patch.manager_adjust_cap,
            patch.commission_on_redeemed_items,
            patch.staff_participation,
            patch.same_day_alert_threshold,
            dto.reason,
            user.claims.sub,
          ] as Knex.RawBinding[],
        );

        if (inserted.rows.length === 0) {
          throw new ConflictException({
            code: 'LOY_SETTINGS_CONFLICT',
            message:
              'Rules already start at this exact moment. Choose another time.',
          });
        }
      }

      if (touchesCore) {
        const corePatch: Record<string, unknown> = {
          updated_at: trx.fn.now(),
          updated_by: user.claims.sub,
        };

        if (dto.balance_scope !== undefined)
          corePatch.balance_scope = dto.balance_scope;
        if (dto.accounting_method !== undefined) {
          corePatch.accounting_method = dto.accounting_method;
        }
        if (dto.gc_min_validity_months !== undefined) {
          corePatch.gc_min_validity_months = dto.gc_min_validity_months;
        }
        if (dto.gc_breakage_enabled !== undefined) {
          corePatch.gc_breakage_enabled = dto.gc_breakage_enabled;
        }
        if (dto.gc_cash_refund_threshold !== undefined) {
          corePatch.gc_cash_refund_threshold = dto.gc_cash_refund_threshold;
        }

        await trx('loy_settings')
          .withSchema(APP)
          .where({ id: 1 })
          .update(corePatch);
      }

      await writeAudit(trx, {
        entityType: 'loy_settings',
        entityId: null,
        eventType: 'settings_changed',
        before: core,
        after: { ...dto, effective_from: effectiveFrom.toISOString() },
        actorUserId: user.claims.sub,
      });

      return { effective_from: effectiveFrom };
    });

    /* a changed point value is revalued as soon as it is in force */
    await this.accounting.revalueIfDue(user.claims.sub);

    return { ...(await this.get()), applied: result };
  }

  async cancelUpcoming(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    const row = await this.db()('loy_settings_history')
      .withSchema(APP)
      .where({ id })
      .andWhere('effective_from', '>', this.db().fn.now())
      .del()
      .returning<RuleSettings[]>('*');

    if (row.length === 0) {
      throw new NotFoundException({
        code: 'LOY_SETTINGS_NOT_UPCOMING',
        message: 'There is no scheduled change with this id.',
      });
    }

    await writeAudit(this.db(), {
      entityType: 'loy_settings',
      entityId: id,
      eventType: 'settings_change_cancelled',
      before: row[0],
      actorUserId: user.claims.sub,
    });
  }

  /* ------------------------------ branches --------------------------- */

  async listBranches() {
    const core = await this.settings.current();

    return this.db()('branches as b')
      .withSchema(APP)
      .leftJoin('loy_branch_programs as p', 'p.branch_id', 'b.id')
      .orderBy('b.name', 'asc')
      .select<
        {
          branch_id: string;
          name: string;
          enabled: boolean;
          enabled_at: Date | null;
          accounting_method: string;
        }[]
      >(
        'b.id as branch_id',
        'b.name',
        this.db().raw('COALESCE(p.enabled, false) AS enabled'),
        'p.enabled_at',
        this.db().raw('?::text AS accounting_method', [core.accounting_method]),
      );
  }

  async setBranch(
    branchId: string,
    enabled: boolean,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, branchId);

    return this.db().transaction(async (trx) => {
      const branch = await trx('branches')
        .withSchema(APP)
        .where({ id: branchId })
        .select<{ id: string }[]>('id')
        .first();

      if (!branch) {
        throw new NotFoundException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Branch was not found.',
        });
      }

      if (enabled) {
        const core = await this.settings.current(trx);
        const missing = await this.accounting.missingMappings(
          trx,
          branchId,
          core.accounting_method,
        );

        if (missing.length > 0) {
          throw new UnprocessableEntityException({
            code: 'LOY_ACCOUNTS_NOT_MAPPED',
            message: 'The branch lacks the system accounts the program needs.',
            missing,
          });
        }
      }

      await trx.raw(
        `INSERT INTO ${APP}.loy_branch_programs (branch_id, enabled, enabled_at, enabled_by)
         VALUES (?, ?, CASE WHEN ? THEN now() END, CASE WHEN ? THEN ?::uuid END)
         ON CONFLICT (branch_id) DO UPDATE
           SET enabled = EXCLUDED.enabled,
               enabled_at = CASE WHEN EXCLUDED.enabled THEN now() ELSE ${APP}.loy_branch_programs.enabled_at END,
               enabled_by = CASE WHEN EXCLUDED.enabled THEN EXCLUDED.enabled_by ELSE ${APP}.loy_branch_programs.enabled_by END,
               updated_at = now()`,
        [branchId, enabled, enabled, enabled, user.claims.sub],
      );
      await writeAudit(trx, {
        entityType: 'loy_branch_program',
        entityId: branchId,
        eventType: enabled ? 'branch_enabled' : 'branch_disabled',
        actorUserId: user.claims.sub,
      });

      return { branch_id: branchId, enabled };
    });
  }

  /* ---------------------------- category rates ----------------------- */

  async listCategoryRates() {
    return this.db()('loy_category_rates as r')
      .withSchema(APP)
      .join('mnu_categories as c', 'c.id', 'r.category_id')
      .orderBy('c.name', 'asc')
      .select<(CategoryRateRow & { category_name: string })[]>(
        'r.*',
        'c.name as category_name',
      );
  }

  private assertRate(rate: string): void {
    const value = new Decimal(rate);

    if (value.lt(0) || value.gt(10)) {
      throw new UnprocessableEntityException({
        code: 'LOY_EARN_RATE_OUT_OF_RANGE',
        message: 'The earn rate must be between 0 and 10.',
      });
    }
  }

  async setCategoryRate(
    dto: SetCategoryRateDto,
    user: AuthenticatedUserContext,
  ): Promise<CategoryRateRow> {
    this.assertRate(dto.earn_rate);

    const category = await this.db()('mnu_categories')
      .withSchema(APP)
      .where({ id: dto.category_id })
      .select<{ id: string }[]>('id')
      .first();

    if (!category) {
      throw new NotFoundException({
        code: 'MNU_CATEGORY_NOT_FOUND',
        message: 'Menu category was not found.',
      });
    }

    const row = await this.db().transaction(async (trx) => {
      const existing = await trx('loy_category_rates')
        .withSchema(APP)
        .where({ category_id: dto.category_id, is_active: true })
        .select<CategoryRateRow[]>('*')
        .first();

      if (existing) {
        const [updated] = await trx('loy_category_rates')
          .withSchema(APP)
          .where({ id: existing.id })
          .update({ earn_rate: dto.earn_rate, updated_at: trx.fn.now() })
          .returning<CategoryRateRow[]>('*');

        await writeAudit(trx, {
          entityType: 'loy_category_rate',
          entityId: existing.id,
          eventType: 'category_rate_changed',
          before: { earn_rate: existing.earn_rate },
          after: { earn_rate: dto.earn_rate },
          actorUserId: user.claims.sub,
        });

        return updated;
      }

      const [created] = await trx('loy_category_rates')
        .withSchema(APP)
        .insert({
          category_id: dto.category_id,
          earn_rate: dto.earn_rate,
          created_by: user.claims.sub,
        })
        .returning<CategoryRateRow[]>('*');

      await writeAudit(trx, {
        entityType: 'loy_category_rate',
        entityId: created.id,
        eventType: 'category_rate_created',
        after: { category_id: dto.category_id, earn_rate: dto.earn_rate },
        actorUserId: user.claims.sub,
      });

      return created;
    });

    return row;
  }

  async updateCategoryRate(
    id: string,
    dto: UpdateCategoryRateDto,
    user: AuthenticatedUserContext,
  ): Promise<CategoryRateRow> {
    if (dto.earn_rate !== undefined) this.assertRate(dto.earn_rate);

    const patch: Record<string, unknown> = { updated_at: this.db().fn.now() };

    if (dto.earn_rate !== undefined) patch.earn_rate = dto.earn_rate;
    if (dto.is_active !== undefined) patch.is_active = dto.is_active;

    let rows: CategoryRateRow[];

    try {
      rows = await this.db()('loy_category_rates')
        .withSchema(APP)
        .where({ id })
        .update(patch)
        .returning<CategoryRateRow[]>('*');
    } catch (error: unknown) {
      if ((error as { code?: string }).code === '23505') {
        throw new ConflictException({
          code: 'LOY_CATEGORY_RATE_EXISTS',
          message: 'This category already has an active rate.',
        });
      }

      throw error;
    }

    if (rows.length === 0) {
      throw new NotFoundException({
        code: 'LOY_CATEGORY_RATE_NOT_FOUND',
        message: 'Category rate was not found.',
      });
    }

    await writeAudit(this.db(), {
      entityType: 'loy_category_rate',
      entityId: id,
      eventType: 'category_rate_updated',
      after: dto,
      actorUserId: user.claims.sub,
    });

    return rows[0];
  }

  async deleteCategoryRate(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    await this.updateCategoryRate(id, { is_active: false }, user);
  }

  /* ----------------------------- tier multiplier --------------------- */

  async listTiers() {
    return this.db()('crm_vip_tiers')
      .withSchema(APP)
      .orderBy('priority', 'asc')
      .select<
        {
          id: string;
          tier_code: string;
          name: string;
          priority: number;
          earn_multiplier: string;
          is_active: boolean;
        }[]
      >('id', 'tier_code', 'name', 'priority', 'earn_multiplier', 'is_active');
  }

  async setTierMultiplier(
    tierId: string,
    multiplier: string,
    user: AuthenticatedUserContext,
  ) {
    const value = new Decimal(multiplier);

    if (value.lt(0) || value.gt(10)) {
      throw new UnprocessableEntityException({
        code: 'LOY_MULTIPLIER_OUT_OF_RANGE',
        message: 'The multiplier must be between 0 and 10.',
      });
    }

    const before = await this.db()('crm_vip_tiers')
      .withSchema(APP)
      .where({ id: tierId })
      .select<{ earn_multiplier: string }[]>('earn_multiplier')
      .first();

    if (!before) {
      throw new NotFoundException({
        code: 'CRM_VIP_TIER_NOT_FOUND',
        message: 'Tier was not found.',
      });
    }

    await this.db()('crm_vip_tiers')
      .withSchema(APP)
      .where({ id: tierId })
      .update({ earn_multiplier: value.toFixed(3) });
    await writeAudit(this.db(), {
      entityType: 'crm_vip_tier',
      entityId: tierId,
      eventType: 'tier_multiplier_changed',
      before,
      after: { earn_multiplier: value.toFixed(3) },
      actorUserId: user.claims.sub,
    });

    return { tier_id: tierId, earn_multiplier: value.toFixed(3) };
  }
}
