import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';

import { AuditLogService } from './audit-log.service';

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const MIN_GAP_MS = 20 * 60 * 60 * 1000;

/*
 * Retention purge of the audit log (FR-AUD-012). Plain setInterval like
 * the other jobs: at most one purge per ~20 hours, the first check one
 * minute after start-up. Disabled with AUDIT_PURGE_DISABLED=true.
 */
@Injectable()
export class AuditJobsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AuditJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private first: NodeJS.Timeout | null = null;

  constructor(private readonly audit: AuditLogService) {}

  onModuleInit(): void {
    if (process.env.AUDIT_PURGE_DISABLED === 'true') {
      return;
    }

    this.first = setTimeout(() => void this.tick(), 60000);
    this.timer = setInterval(() => void this.tick(), SIX_HOURS_MS);
  }

  onModuleDestroy(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    try {
      const settings = await this.audit.getSettings();
      const last = settings.last_purge_at
        ? new Date(settings.last_purge_at).getTime()
        : 0;

      if (Date.now() - last < MIN_GAP_MS) {
        return;
      }

      const removed = await this.audit.purgeExpired();

      await this.audit.record({
        module: 'SYS',
        action: 'audit.purged',
        entityType: 'aud_events',
        source: 'system',
        details: { retention_days: settings.retention_days, removed },
      });
    } catch (error) {
      this.logger.error(
        `Audit purge failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
