import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../../../database/database.service';
import { OrgAuditService } from '../common/org-audit.service';
import { APP } from '../common/org.util';
import type { Db } from '../common/org.util';
import type { UpdateOrgSettingsDto } from '../dto/org-ext.dto';

export interface OrgSettings {
  account_request_sla_hours: number;
  activation_notice_days: number;
  enforce_activation: boolean;
  ic_auto_reconcile: boolean;
  ic_reconcile_day: number;
  ic_variance_tolerance: string;
  tax_identity_notice_days: number;
  max_dimensions: number;
  hierarchical_close_enforced: boolean;
  period_reopen_max_days: number;
  last_reconcile_month: string | null;
  updated_at: Date | null;
}

const COLUMNS = [
  'account_request_sla_hours',
  'activation_notice_days',
  'enforce_activation',
  'ic_auto_reconcile',
  'ic_reconcile_day',
  'ic_variance_tolerance',
  'tax_identity_notice_days',
  'max_dimensions',
  'hierarchical_close_enforced',
  'period_reopen_max_days',
  'last_reconcile_month',
  'updated_at',
];

@Injectable()
export class OrgSettingsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: OrgAuditService,
  ) {}

  async get(db?: Db): Promise<OrgSettings> {
    const connection = db ?? this.databaseService.getConnection();
    const row = await connection('org_settings')
      .withSchema(APP)
      .select<OrgSettings[]>(COLUMNS)
      .where({ id: 1 })
      .first();

    if (!row) {
      throw new Error('org_settings row is missing.');
    }

    return row;
  }

  async update(
    dto: UpdateOrgSettingsDto,
    actorUserId: string,
  ): Promise<OrgSettings> {
    const knex = this.databaseService.getConnection();

    return knex.transaction(async (trx) => {
      const before = await this.get(trx);
      const patch: Record<string, unknown> = {};

      if (dto.account_request_sla_hours !== undefined) {
        patch.account_request_sla_hours = dto.account_request_sla_hours;
      }

      if (dto.activation_notice_days !== undefined) {
        patch.activation_notice_days = dto.activation_notice_days;
      }

      if (dto.enforce_activation !== undefined) {
        patch.enforce_activation = dto.enforce_activation;
      }

      if (dto.ic_auto_reconcile !== undefined) {
        patch.ic_auto_reconcile = dto.ic_auto_reconcile;
      }

      if (dto.ic_reconcile_day !== undefined) {
        patch.ic_reconcile_day = dto.ic_reconcile_day;
      }

      if (dto.ic_variance_tolerance !== undefined) {
        patch.ic_variance_tolerance = dto.ic_variance_tolerance;
      }

      if (dto.tax_identity_notice_days !== undefined) {
        patch.tax_identity_notice_days = dto.tax_identity_notice_days;
      }

      if (dto.max_dimensions !== undefined) {
        patch.max_dimensions = dto.max_dimensions;
      }

      if (dto.hierarchical_close_enforced !== undefined) {
        patch.hierarchical_close_enforced = dto.hierarchical_close_enforced;
      }

      if (dto.period_reopen_max_days !== undefined) {
        patch.period_reopen_max_days = dto.period_reopen_max_days;
      }

      if (Object.keys(patch).length > 0) {
        await trx('org_settings')
          .withSchema(APP)
          .where({ id: 1 })
          .update({
            ...patch,
            updated_by: actorUserId,
            updated_at: trx.fn.now(),
          });
      }

      const after = await this.get(trx);

      await this.audit.record(trx, {
        entity: 'settings',
        eventType: 'org_settings_changed',
        before,
        after,
        actorUserId,
      });

      return after;
    });
  }

  async markReconciled(month: string): Promise<void> {
    await this.databaseService
      .getConnection()('org_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .update({ last_reconcile_month: month });
  }
}
