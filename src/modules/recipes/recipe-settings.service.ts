import {
  ForbiddenException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthorizationAssignment } from '../../auth/authorization/authorization.types';

import { UpdateRecipeSettingsDto } from './dto/update-recipe-settings.dto';
import { RecipesRepository } from './recipes.repository';
import type { RecipeSettings, RecipeSettingsView } from './recipes.types';

const KITCHEN_FIELDS = [
  'approver_role_codes',
  'yield_variance_warning_pts',
  'auto_86_interval_minutes',
] as const;
const COST_FIELDS = [
  'food_cost_warning_pct',
  'food_cost_critical_pct',
  'substitute_approval_pct',
] as const;

/*
 * True when any branch / tenant assignment allows the permission and
 * none denies it (settings are restaurant-wide).
 */
function hasPermission(
  assignments: AuthorizationAssignment[],
  code: string,
): boolean {
  let allow = false;

  for (const assignment of assignments) {
    if (assignment.scope_type === 'station') continue;

    for (const grant of assignment.permissions) {
      if (grant.code !== code) continue;
      if (grant.effect === 'deny') return false;
      allow = true;
    }
  }

  return allow;
}

/*
 * RCP B-0 — kitchen / recipe settings (decision 2026-10-11).
 */
@Injectable()
export class RecipeSettingsService {
  constructor(private readonly repository: RecipesRepository) {}

  async get(): Promise<RecipeSettingsView> {
    const settings = await this.repository.getSettings();

    return {
      ...settings,
      available_roles: await this.repository.listActiveRoles(),
    };
  }

  /*
   * Used later by the approval flow.
   */
  getSettings(): Promise<RecipeSettings> {
    return this.repository.getSettings();
  }

  async update(
    dto: UpdateRecipeSettingsDto,
    assignments: AuthorizationAssignment[],
    actorUserId: string,
  ): Promise<RecipeSettingsView> {
    const sent = (fields: readonly string[]) =>
      fields.filter(
        (field) => (dto as Record<string, unknown>)[field] !== undefined,
      );
    const kitchen = sent(KITCHEN_FIELDS);
    const cost = sent(COST_FIELDS);

    if (kitchen.length === 0 && cost.length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one field is required.',
      });
    }

    /*
     * The accountant (cost permission only) cannot touch kitchen fields.
     */
    if (
      kitchen.length > 0 &&
      !hasPermission(assignments, 'rcp.settings.configure')
    ) {
      throw new ForbiddenException({
        code: 'SETTINGS_FIELD_NOT_ALLOWED',
        message: 'You can only change the cost settings.',
        fields: kitchen,
      });
    }

    if (
      cost.length > 0 &&
      !hasPermission(assignments, 'rcp.settings.configure_cost')
    ) {
      throw new ForbiddenException({
        code: 'SETTINGS_FIELD_NOT_ALLOWED',
        message: 'You cannot change the cost settings.',
        fields: cost,
      });
    }

    const current = await this.repository.getSettings();
    const data: Record<string, unknown> = {};

    if (dto.approver_role_codes !== undefined) {
      const codes = dto.approver_role_codes.map((code) =>
        code.trim().toUpperCase(),
      );
      const active = new Set(
        (await this.repository.listActiveRoles()).map((role) => role.code),
      );
      const unknown = codes.filter((code) => !active.has(code));

      if (unknown.length > 0) {
        throw new UnprocessableEntityException({
          code: 'UNKNOWN_ROLE',
          message: 'Some roles do not exist or are inactive.',
          roles: unknown,
        });
      }

      data.approver_role_codes = codes;
    }

    const warning = new Decimal(
      dto.food_cost_warning_pct ?? current.food_cost_warning_pct,
    );
    const critical = new Decimal(
      dto.food_cost_critical_pct ?? current.food_cost_critical_pct,
    );

    if (warning.greaterThan(critical)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_THRESHOLD_ORDER',
        message: 'The warning % must not be more than the critical %.',
      });
    }

    if (dto.food_cost_warning_pct !== undefined)
      data.food_cost_warning_pct = warning.toFixed(2);
    if (dto.food_cost_critical_pct !== undefined)
      data.food_cost_critical_pct = critical.toFixed(2);
    if (dto.substitute_approval_pct !== undefined) {
      data.substitute_approval_pct = new Decimal(
        dto.substitute_approval_pct,
      ).toFixed(2);
    }
    if (dto.yield_variance_warning_pts !== undefined) {
      data.yield_variance_warning_pts = new Decimal(
        dto.yield_variance_warning_pts,
      ).toFixed(2);
    }

    if (dto.auto_86_interval_minutes !== undefined) {
      data.auto_86_interval_minutes = dto.auto_86_interval_minutes;
    }

    await this.repository.updateSettings({
      ...data,
      updated_by: actorUserId,
      updated_at: new Date(),
    });

    return this.get();
  }
}
