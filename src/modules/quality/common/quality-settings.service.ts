import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { UpdateQualitySettingsDto } from '../dto/quality.dto';

import { QualityAuditService } from './quality-audit.service';
import { APP } from './quality.util';
import type { Db } from './quality.util';

export interface QualitySettings {
  variance_review_threshold_pct: string;
  waste_repeat_count: number;
  waste_repeat_days: number;
  complaint_pattern_count: number;
  complaint_pattern_days: number;
  compliance_alert_threshold: string;
  compliance_alert_window: number;
  compliance_default_tolerance_pct: string;
  haccp_overdue_grace_minutes: number;
  updated_at: Date;
}

/* BR-QLT-06 - thresholds are settings, never constants */
@Injectable()
export class QualitySettingsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly audit: QualityAuditService,
  ) {}

  async get(db?: Db): Promise<QualitySettings> {
    const conn = db ?? this.database.getConnection();
    const row = await conn('qlt_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<QualitySettings[]>(
        'variance_review_threshold_pct',
        'waste_repeat_count',
        'waste_repeat_days',
        'complaint_pattern_count',
        'complaint_pattern_days',
        'compliance_alert_threshold',
        'compliance_alert_window',
        'compliance_default_tolerance_pct',
        'haccp_overdue_grace_minutes',
        'updated_at',
      )
      .first();

    if (!row) {
      throw new Error('qlt_settings row is missing.');
    }

    return row;
  }

  async update(
    dto: UpdateQualitySettingsDto,
    actorUserId: string,
  ): Promise<QualitySettings> {
    const knex = this.database.getConnection();

    await knex.transaction(async (trx) => {
      const before = await this.get(trx);
      const patch: Record<string, unknown> = {
        updated_by: actorUserId,
        updated_at: trx.fn.now(),
      };

      for (const [key, value] of Object.entries(dto)) {
        if (value !== undefined) patch[key] = value;
      }

      await trx('qlt_settings').withSchema(APP).where({ id: 1 }).update(patch);

      await this.audit.record(trx, {
        entity: 'qlt_settings',
        action: 'update',
        before,
        after: dto,
        actorUserId,
      });
    });

    return this.get();
  }
}
