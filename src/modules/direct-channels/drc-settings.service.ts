import { Injectable, NotFoundException } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type { UpdateDrcSettingsDto } from './dto/drc-admin.dto';
import { APP } from './drc.constants';
import type { BranchLite, BranchSettingsRow } from './drc.types';

const BRANCH_COLUMNS = [
  'id',
  'code',
  'name',
  'status',
  'currency_code',
  'timezone_code',
  'country_code',
  'sales_channels',
  'latitude',
  'longitude',
];

/* what a branch without a drc_branch_settings row gets: online ordering OFF */
export function defaultSettings(branchId: string): BranchSettingsRow {
  return {
    branch_id: branchId,
    online_enabled: false,
    accept_delivery: true,
    accept_pickup: true,
    accept_dine_in: false,
    accept_scheduled: true,
    min_prep_minutes: 30,
    schedule_max_days: 7,
    cod_enabled: true,
    cod_max_amount: null,
    online_payment_enabled: false,
    guest_checkout_enabled: true,
    require_allergen_ack: false,
    allergen_notice: null,
    pos_terminal_id: null,
    pos_user_id: null,
    auto_send_to_kitchen: true,
    address: null,
    updated_at: null,
    updated_by: null,
  };
}

@Injectable()
export class DrcSettingsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async get(branchId: string): Promise<BranchSettingsRow> {
    const row = await this.db()('drc_branch_settings')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<BranchSettingsRow[]>('*')
      .first();

    return row ?? defaultSettings(branchId);
  }

  async branchById(id: string): Promise<BranchLite> {
    const row = await this.db()('branches')
      .withSchema(APP)
      .where({ id })
      .select<BranchLite[]>(BRANCH_COLUMNS)
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    return row;
  }

  async branchByCode(code: string): Promise<BranchLite> {
    const row = await this.db()('branches')
      .withSchema(APP)
      .whereRaw('lower(code) = lower(?)', [code])
      .where({ status: 'active' })
      .select<BranchLite[]>(BRANCH_COLUMNS)
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'There is no branch with this code.',
      });
    }

    return row;
  }

  /* a branch that takes online orders (settings on + active) */
  async onlineBranchByCode(
    code: string,
  ): Promise<{ branch: BranchLite; settings: BranchSettingsRow }> {
    const branch = await this.branchByCode(code);
    const settings = await this.get(branch.id);

    if (!settings.online_enabled) {
      throw new NotFoundException({
        code: 'DRC_ONLINE_DISABLED',
        message: 'This branch does not take online orders.',
      });
    }

    return { branch, settings };
  }

  async update(
    branchId: string,
    dto: UpdateDrcSettingsDto,
    userId: string,
  ): Promise<BranchSettingsRow> {
    await this.branchById(branchId);

    const patch: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(dto)) {
      if (value === undefined) continue;

      patch[key] = key === 'allergen_notice' ? JSON.stringify(value) : value;
    }

    await this.db()('drc_branch_settings')
      .withSchema(APP)
      .insert({
        branch_id: branchId,
        ...patch,
        updated_at: new Date(),
        updated_by: userId,
      })
      .onConflict('branch_id')
      .merge({ ...patch, updated_at: new Date(), updated_by: userId });

    return this.get(branchId);
  }
}
