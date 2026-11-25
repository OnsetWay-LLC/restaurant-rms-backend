import { unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';

import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';

import { BackupService } from './backup.service';
import type { BackupRow } from './backup.types';

const APP = 'app';
const TICK_MS = 10 * 60 * 1000;
const STALE_RUNNING_MS = 3 * 60 * 60 * 1000;

function sameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/*
 * Optional nightly backup, controlled by sys_settings (enabled, hour,
 * retention_days). A plain timer like the other jobs (no queue). Only
 * scheduled and pre-restore backups are removed by the retention rule;
 * manual backups stay until the owner deletes them, and the newest
 * completed backup is never removed.
 */
@Injectable()
export class BackupJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(BackupJobsService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly backups: BackupService,
    private readonly databaseService: DatabaseService,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.failStale();
  }

  onApplicationShutdown(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }

    this.timer = null;
  }

  /* a crash during a backup leaves a row in 'running' forever */
  async failStale(): Promise<void> {
    try {
      await this.databaseService
        .getConnection()('sys_backups')
        .withSchema(APP)
        .where({ status: 'running' })
        .andWhere('created_at', '<', new Date(Date.now() - STALE_RUNNING_MS))
        .update({
          status: 'failed',
          error_message: 'Interrupted (the server stopped during the backup).',
          finished_at: new Date(),
        });
    } catch (error) {
      this.logger.warn(
        `Stale backup check skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async tick(): Promise<void> {
    try {
      const settings = await this.backups.getSettings();

      if (!settings.backup_enabled) {
        return;
      }

      const now = new Date();
      const last = settings.last_auto_backup_at;
      /* R1_RPT_DIO: 6 / 12 hour schedule (FR-DIO-009); 24 keeps the daily hour */
      const interval =
        (
          await this.databaseService
            .getConnection()('sys_settings')
            .withSchema(APP)
            .where({ id: 1 })
            .select<{ backup_interval_hours: number }[]>(
              'backup_interval_hours',
            )
            .first()
        )?.backup_interval_hours ?? 24;
      const due =
        interval < 24
          ? !last ||
            now.getTime() - last.getTime() >= interval * 3600000 - 60000
          : now.getHours() === settings.backup_hour &&
            !(last && sameLocalDay(last, now));

      if (due) {
        /* the attempt is stamped first so a failing tool is not retried every tick */
        await this.databaseService
          .getConnection()('sys_settings')
          .withSchema(APP)
          .where({ id: 1 })
          .update({ last_auto_backup_at: now });

        await this.backups.createScheduled();
        this.logger.log('Nightly backup completed.');
      }

      await this.cleanup(settings.retention_days);
    } catch (error) {
      this.logger.error(
        `Backup job failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async cleanup(retentionDays: number): Promise<number> {
    const knex = this.databaseService.getConnection();
    const cutoff = new Date(Date.now() - retentionDays * 86400000);

    const newest = await knex('sys_backups')
      .withSchema(APP)
      .where({ status: 'completed' })
      .orderBy('created_at', 'desc')
      .select<{ id: string }[]>('id')
      .first();

    const expired = await knex('sys_backups')
      .withSchema(APP)
      .whereIn('kind', ['scheduled', 'pre_restore'])
      .whereIn('status', ['completed', 'failed'])
      .andWhere('created_at', '<', cutoff)
      .select<BackupRow[]>('*');

    let removed = 0;

    for (const row of expired) {
      if (newest && row.id === newest.id) {
        continue;
      }

      try {
        await unlink(join(this.backups.backupDir(), basename(row.file_name)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.logger.warn(
            `Could not delete expired backup file ${row.file_name}`,
          );
          continue;
        }
      }

      await knex('sys_backups').withSchema(APP).where({ id: row.id }).delete();
      removed += 1;
    }

    if (removed > 0) {
      this.logger.log(`Retention removed ${removed} old backup(s).`);
    }

    return removed;
  }
}
