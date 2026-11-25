import { Injectable, NotFoundException } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type { UpdateReturnSettingsDto } from './dto/returns.dto';
import type { ReturnSettingsRow, ReturnSettingsView } from './returns.types';

const APP = 'app';

export const DEFAULT_WASTE_REASONS = [
  'quality',
  'spoiled',
  'wrong_prep',
  'cold',
  'burnt',
  'customer_complaint',
  'foreign_object',
];

/* RET settings per branch. No row = the defaults below. */
@Injectable()
export class ReturnSettingsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async get(branchId: string): Promise<ReturnSettingsView> {
    const row = await this.db()('ret_settings')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<ReturnSettingsRow[]>('*')
      .first();

    if (row) return { ...row, is_default: false };

    return {
      branch_id: branchId,
      auto_restock: true,
      default_disposition: 'restock',
      waste_reason_codes: DEFAULT_WASTE_REASONS,
      none_reason_codes: [],
      block_cash_over_drawer: false,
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
    dto: UpdateReturnSettingsDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, branchId);
    await this.assertBranch(branchId);

    const current = await this.get(branchId);
    const next = {
      branch_id: branchId,
      auto_restock: dto.auto_restock ?? current.auto_restock,
      default_disposition:
        dto.default_disposition ?? current.default_disposition,
      waste_reason_codes: dto.waste_reason_codes ?? current.waste_reason_codes,
      none_reason_codes: dto.none_reason_codes ?? current.none_reason_codes,
      block_cash_over_drawer:
        dto.block_cash_over_drawer ?? current.block_cash_over_drawer,
      updated_at: new Date(),
      updated_by: user.claims.sub,
    };

    await this.db()('ret_settings')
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
