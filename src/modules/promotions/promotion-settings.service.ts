import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { DatabaseService } from '../../database/database.service';

import type { UpdatePromoSettingsDto } from './dto/promotion.dto';
import type { EngineSettings } from './engine/engine.types';
import { APP, unprocessable } from './promotions.common';
import type { Db } from './promotions.common';

/* money has three decimals (JOD); rounding is half-up (decision B6) */
export const CURRENCY_SCALE = 3;

export interface PromoSettingsRow {
  stacking_mode: 'priority' | 'best_for_customer';
  vip_precedence: 'canon' | 'promotion_first';
  best_combo_cap: number;
  max_total_discount_percent: string | null;
  max_total_discount_amount: string | null;
  manual_discount_mode:
    'block_manual_when_promo' | 'allow_with_approval' | 'allow_free';
  require_approval: boolean;
  finance_approval_threshold: string;
  finance_approval_discount_percent: string;
  simulation_required_budget: string;
  free_item_accounting: 'promotion_expense' | 'sales_discount';
  free_item_tax_policy: 'zero_rated_gift' | 'tax_on_cost' | 'tax_on_full_price';
  coupon_reserve_minutes: number;
  updated_at: Date | null;
  updated_by: string | null;
}

/*
 * BR-PRM-30 — the discount cap, the manual-discount policy and the stacking
 * policy are one central setting. There is no branch-level copy of any of
 * them (and so no branch route to read or write one).
 */
@Injectable()
export class PromotionSettingsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async get(db?: Db): Promise<PromoSettingsRow> {
    const row = await (db ?? this.db())('prm_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<PromoSettingsRow[]>('*')
      .first();

    if (!row) {
      throw unprocessable(
        'PRM_SETTINGS_MISSING',
        'Promotion settings are not initialised.',
      );
    }

    return row;
  }

  engineSettings(row: PromoSettingsRow): EngineSettings {
    return {
      stacking_mode: row.stacking_mode,
      vip_precedence: row.vip_precedence,
      best_combo_cap: row.best_combo_cap,
      max_total_discount_percent: row.max_total_discount_percent,
      max_total_discount_amount: row.max_total_discount_amount,
      currency_scale: CURRENCY_SCALE,
    };
  }

  async update(dto: UpdatePromoSettingsDto, user: AuthenticatedUserContext) {
    const patch: Record<string, unknown> = {};
    const keys: (keyof UpdatePromoSettingsDto)[] = [
      'stacking_mode',
      'vip_precedence',
      'best_combo_cap',
      'manual_discount_mode',
      'require_approval',
      'finance_approval_threshold',
      'finance_approval_discount_percent',
      'simulation_required_budget',
      'free_item_accounting',
      'free_item_tax_policy',
      'coupon_reserve_minutes',
    ];

    for (const key of keys) {
      if (dto[key] !== undefined) patch[key] = dto[key];
    }

    if (dto.clear_discount_cap === true) {
      patch.max_total_discount_percent = null;
      patch.max_total_discount_amount = null;
    } else {
      if (dto.max_total_discount_percent !== undefined) {
        if (
          dto.max_total_discount_percent !== null &&
          Number(dto.max_total_discount_percent) > 100
        ) {
          throw unprocessable(
            'PRM_PERCENT_OUT_OF_RANGE',
            'The cap percentage cannot be above 100.',
          );
        }

        patch.max_total_discount_percent = dto.max_total_discount_percent;
      }

      if (dto.max_total_discount_amount !== undefined) {
        patch.max_total_discount_amount = dto.max_total_discount_amount;
      }
    }

    return this.db().transaction(async (trx) => {
      const before = await this.get(trx);

      if (Object.keys(patch).length > 0) {
        await trx('prm_settings')
          .withSchema(APP)
          .where({ id: 1 })
          .update({
            ...patch,
            updated_at: trx.fn.now(),
            updated_by: user.claims.sub,
          });

        const capChanged =
          'max_total_discount_percent' in patch ||
          'max_total_discount_amount' in patch;

        await trx('prm_audit_events')
          .withSchema(APP)
          .insert({
            entity_type: 'settings',
            event_type: capChanged
              ? 'discount_cap_changed'
              : 'settings_changed',
            before_value: JSON.stringify(before),
            after_value: JSON.stringify(patch),
            actor_user_id: user.claims.sub,
          });
        await trx('prm_ruleset_state')
          .withSchema(APP)
          .where({ id: 1 })
          .update({
            version: trx.raw('version + 1'),
            updated_at: trx.fn.now(),
          });
      }

      return this.get(trx);
    });
  }
}
