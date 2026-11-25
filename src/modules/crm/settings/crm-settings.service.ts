import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { CrmAuditService } from '../common/crm-audit.service';
import type { UpdateCrmSettingsDto } from '../dto/crm-extra.dto';

const APP = 'app';

export interface CrmSettings {
  retention_months: number;
  auto_anonymize: boolean;
  consent_version: string;
  consent_text: string;
  health_active_days: number;
  health_regular_days: number;
  health_at_risk_days: number;
  updated_at: Date | null;
}

const KEYS = [
  'retention_months',
  'auto_anonymize',
  'consent_version',
  'consent_text',
  'health_active_days',
  'health_regular_days',
  'health_at_risk_days',
] as const;

/* decisions B5 / B7 / A6 — owner-editable CRM settings (nothing hardcoded) */
@Injectable()
export class CrmSettingsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: CrmAuditService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async get(): Promise<CrmSettings> {
    const row = await this.db()('crm_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<CrmSettings[]>(...KEYS, 'updated_at')
      .first();

    return row as CrmSettings;
  }

  async update(dto: UpdateCrmSettingsDto, user: AuthenticatedUserContext) {
    const before = await this.get();
    const patch: Record<string, unknown> = {};

    for (const key of KEYS) {
      if (dto[key] !== undefined && dto[key] !== null) patch[key] = dto[key];
    }

    const merged = { ...before, ...patch };

    if (!(
      merged.health_active_days < merged.health_regular_days &&
      merged.health_regular_days < merged.health_at_risk_days
    )) {
      throw new UnprocessableEntityException({
        code: 'CRM_HEALTH_THRESHOLDS_INVALID',
        message:
          'The health thresholds must increase: active < regular < at risk.',
      });
    }

    if (Object.keys(patch).length > 0) {
      await this.db()('crm_settings')
        .withSchema(APP)
        .where({ id: 1 })
        .update({
          ...patch,
          updated_at: this.db().fn.now(),
          updated_by: user.claims.sub,
        });
      await this.audit.record({
        customerId: null,
        entityType: 'crm_settings',
        eventType: 'settings_updated',
        before,
        after: patch,
        actorUserId: user.claims.sub,
      });
    }

    return this.get();
  }
}
