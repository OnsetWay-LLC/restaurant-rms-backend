import { Injectable, NotFoundException } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { DatabaseService } from '../../database/database.service';

import type { UpdateRatingSettingsDto } from './dto/ratings.dto';
import { APP } from './ratings.constants';
import type { RatingSettingsRow, RatingSettingsView } from './ratings.types';

/* RTG settings per branch (SRS: thresholds are configurable, no hard-coded values). No row = defaults. */
@Injectable()
export class RatingSettingsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async get(branchId: string): Promise<RatingSettingsView> {
    const row = await this.db()('rtg_settings')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<RatingSettingsRow[]>('*')
      .first();

    if (row) return { ...row, is_default: false };

    return {
      branch_id: branchId,
      enabled: true,
      token_valid_days: 7,
      auto_link_enabled: true,
      low_threshold: 2,
      item_low_threshold: 2,
      alert_enabled: true,
      fraud_max_attempts: 3,
      fraud_window_minutes: 60,
      dispatch_enabled: false,
      dispatch_delay_minutes: 10,
      updated_at: null,
      updated_by: null,
      is_default: true,
    };
  }

  async getForUser(branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);
    await this.assertBranch(branchId);

    return this.get(branchId);
  }

  async update(
    branchId: string,
    dto: UpdateRatingSettingsDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, branchId);
    await this.assertBranch(branchId);

    const current = await this.get(branchId);
    const next = {
      branch_id: branchId,
      enabled: dto.enabled ?? current.enabled,
      token_valid_days: dto.token_valid_days ?? current.token_valid_days,
      auto_link_enabled: dto.auto_link_enabled ?? current.auto_link_enabled,
      low_threshold: dto.low_threshold ?? current.low_threshold,
      item_low_threshold: dto.item_low_threshold ?? current.item_low_threshold,
      alert_enabled: dto.alert_enabled ?? current.alert_enabled,
      fraud_max_attempts: dto.fraud_max_attempts ?? current.fraud_max_attempts,
      fraud_window_minutes:
        dto.fraud_window_minutes ?? current.fraud_window_minutes,
      dispatch_enabled: dto.dispatch_enabled ?? current.dispatch_enabled,
      dispatch_delay_minutes:
        dto.dispatch_delay_minutes ?? current.dispatch_delay_minutes,
      updated_at: new Date(),
      updated_by: user.claims.sub,
    };

    await this.db()('rtg_settings')
      .withSchema(APP)
      .insert(next)
      .onConflict('branch_id')
      .merge();

    return this.get(branchId);
  }

  private async assertBranch(branchId: string): Promise<void> {
    const branch = await this.db()('branches')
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
  }
}
