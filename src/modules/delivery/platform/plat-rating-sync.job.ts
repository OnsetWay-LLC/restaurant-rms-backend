import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { PlatRatingsService } from './plat-ratings.service';

const EVERY_MS = 5 * 60 * 1000;

/*
 * Z1_GLUE: pushes the platform ratings that are not yet in the ratings module
 * (first start after the sink was bound, a failed push, a branch that became
 * known later). A first pass runs shortly after start-up, then every 5 min.
 * DLV_JOBS_DISABLED=true (shared with the other delivery jobs) stops it.
 */
@Injectable()
export class PlatRatingSyncJob
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(PlatRatingSyncJob.name);
  private timer: NodeJS.Timeout | null = null;
  private first: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly ratings: PlatRatingsService) {}

  onApplicationBootstrap(): void {
    if (process.env.DLV_JOBS_DISABLED === 'true') return;

    this.first = setTimeout(() => {
      void this.tick();
    }, 30_000);
    this.first.unref();
    this.timer = setInterval(() => {
      void this.tick();
    }, EVERY_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.first) clearTimeout(this.first);

    this.timer = null;
    this.first = null;
  }

  async tick(): Promise<void> {
    if (this.running) return;

    this.running = true;

    try {
      const result = await this.ratings.syncPending(200);

      if (result.synced > 0)
        this.logger.log(
          `${result.synced} platform rating(s) pushed to the ratings module.`,
        );
    } catch (error) {
      this.logger.warn(
        `Platform rating sync failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    } finally {
      this.running = false;
    }
  }
}
