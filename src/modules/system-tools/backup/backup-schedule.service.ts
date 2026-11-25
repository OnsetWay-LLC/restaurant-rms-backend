import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { SysAuditService } from '../audit/sys-audit.service';
import type { BackupScheduleDto } from '../data-io/data-io.dto';

const APP = 'app';

export interface BackupScheduleView {
  backup_enabled: boolean;
  interval_hours: 6 | 12 | 24;
  backup_hour: number;
  retention_days: number;
  last_auto_backup_at: Date | null;
  next_run_at: string | null;
}

interface ScheduleRow {
  backup_enabled: boolean;
  backup_interval_hours: 6 | 12 | 24;
  backup_hour: number;
  retention_days: number;
  last_auto_backup_at: Date | null;
}

/* FR-DIO-009: scheduled backups every 6, 12 or 24 hours (the job reads the same columns). */
@Injectable()
export class BackupScheduleService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: SysAuditService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async get(): Promise<BackupScheduleView> {
    const row = await this.db()('sys_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<ScheduleRow[]>(
        'backup_enabled',
        'backup_interval_hours',
        'backup_hour',
        'retention_days',
        'last_auto_backup_at',
      )
      .first();
    const r: ScheduleRow = row ?? {
      backup_enabled: false,
      backup_interval_hours: 24,
      backup_hour: 3,
      retention_days: 30,
      last_auto_backup_at: null,
    };
    let next: string | null = null;

    if (r.backup_enabled) {
      next =
        r.backup_interval_hours < 24 && r.last_auto_backup_at
          ? new Date(
              r.last_auto_backup_at.getTime() +
                r.backup_interval_hours * 3600000,
            ).toISOString()
          : null;
    }

    return {
      backup_enabled: r.backup_enabled,
      interval_hours: r.backup_interval_hours,
      backup_hour: r.backup_hour,
      retention_days: r.retention_days,
      last_auto_backup_at: r.last_auto_backup_at,
      next_run_at: next,
    };
  }

  async update(
    dto: BackupScheduleDto,
    userId: string,
    ip: string | null,
  ): Promise<BackupScheduleView> {
    const before = await this.get();
    const patch: Record<string, unknown> = {};

    if (dto.backup_enabled !== undefined)
      patch.backup_enabled = dto.backup_enabled;
    if (dto.interval_hours !== undefined)
      patch.backup_interval_hours = dto.interval_hours;
    if (dto.backup_hour !== undefined) patch.backup_hour = dto.backup_hour;

    if (Object.keys(patch).length > 0) {
      await this.db()('sys_settings')
        .withSchema(APP)
        .where({ id: 1 })
        .update({ ...patch, updated_at: new Date(), updated_by: userId });
      await this.audit.record({
        actorUserId: userId,
        action: 'backup.settings_changed',
        entityType: 'sys_settings',
        entityId: '1',
        details: { before, after: patch, via: 'backup-schedule' },
        ip,
      });
    }

    return this.get();
  }
}
