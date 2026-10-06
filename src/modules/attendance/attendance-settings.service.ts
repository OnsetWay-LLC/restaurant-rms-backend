import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';

import { UpdateBranchSettingsDto } from './dto/update-branch-settings.dto';

import { AttendanceRepository } from './attendance.repository';
import { DEFAULT_SETTINGS } from './attendance-summary.service';
import type { BranchSettings } from './attendance.types';
import { buildBlockList } from './attendance.utils';

export type BranchSettingsView = Omit<
  BranchSettings,
  'created_at' | 'updated_at' | 'updated_by'
> & {
  configured: boolean;
  updated_by: string | null;
  updated_at: Date | null;
};

/*
 * Branch attendance settings: how punches are verified (branch
 * network IP and / or GPS geofence — FR-ATT-003), grace (FR-ATT-007),
 * default daily hours (FR-ATT-006) and overtime policy (FR-ATT-009).
 */
@Injectable()
export class AttendanceSettingsService {
  constructor(private readonly repository: AttendanceRepository) {}

  async getSettings(
    branchId: string,
    scope: DataScope,
  ): Promise<BranchSettingsView> {
    await this.getBranch(branchId, scope);

    const stored = await this.repository.findSettings(branchId);

    if (!stored) {
      return {
        branch_id: branchId,
        ...DEFAULT_SETTINGS,
        configured: false,
        updated_by: null,
        updated_at: null,
      };
    }

    return {
      ...stored,
      configured: true,
    };
  }

  async updateSettings(
    branchId: string,
    dto: UpdateBranchSettingsDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<BranchSettingsView> {
    await this.getBranch(branchId, scope);

    const current = await this.getSettings(branchId, scope);
    const data: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(dto)) {
      if (value !== undefined) data[key] = value;
    }

    if (dto.allowed_ips !== undefined) {
      const ips = dto.allowed_ips.map((ip) => ip.trim());
      buildBlockList(ips);
      data.allowed_ips = ips;
    }

    const merged = { ...current, ...data } as BranchSettingsView;
    const hasIps = merged.allowed_ips.length > 0;
    const hasCenter = merged.center_lat !== null && merged.center_lng !== null;

    if ((merged.center_lat === null) !== (merged.center_lng === null)) {
      throw new UnprocessableEntityException({
        code: 'GEOFENCE_CENTER_INCOMPLETE',
        message: 'Send both center_lat and center_lng (or clear both).',
      });
    }

    const needsIps = merged.check_in_mode !== 'gps';
    const needsCenter = merged.check_in_mode !== 'ip';

    if (needsIps && !hasIps) {
      throw new UnprocessableEntityException({
        code: 'ALLOWED_IPS_REQUIRED',
        message: `Mode "${merged.check_in_mode}" needs the branch network IPs (allowed_ips).`,
      });
    }

    if (needsCenter && !hasCenter) {
      throw new UnprocessableEntityException({
        code: 'GEOFENCE_CENTER_REQUIRED',
        message: `Mode "${merged.check_in_mode}" needs the branch location (center_lat, center_lng).`,
      });
    }

    /*
     * Store the full row (defaults included on the first save).
     */
    const row: Record<string, unknown> = { ...merged };

    delete row.branch_id;
    delete row.configured;
    delete row.created_at;
    delete row.updated_at;
    row.updated_by = actorUserId;

    await this.repository.upsertSettings(branchId, row);

    return this.getSettings(branchId, scope);
  }

  private async getBranch(branchId: string, scope: DataScope): Promise<void> {
    const branch = await this.repository.findBranch(branchId);

    if (!branch) {
      throw new UnprocessableEntityException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    assertBranchInScope(scope, branchId);
  }
}
