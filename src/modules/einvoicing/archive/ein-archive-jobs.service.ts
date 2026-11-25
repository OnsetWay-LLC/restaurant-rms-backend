import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { EinArchiveService } from './ein-archive.service';

const TICK_MS = 60 * 1000;
const BATCH = 50;

/*
 * Archives every accepted document within about a minute of its acceptance
 * (FR-EIV-018 asks for 5 minutes). Plain timer like the other EIN jobs;
 * EIN_JOBS_DISABLED=true stops it. A failure is only logged and retried at the
 * next tick (the archive is independent of the submission queue).
 */
@Injectable()
export class EinArchiveJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(EinArchiveJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly archive: EinArchiveService) {}

  onApplicationBootstrap(): void {
    if (process.env.EIN_JOBS_DISABLED === 'true') return;

    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<number> {
    if (this.running) return 0;

    this.running = true;

    try {
      return await this.archive.archiveDue(BATCH, null);
    } catch (error) {
      this.logger.error(`E-invoice archive job failed: ${String(error)}`);

      return 0;
    } finally {
      this.running = false;
    }
  }
}
