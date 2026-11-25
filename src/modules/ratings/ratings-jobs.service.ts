import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { DatabaseService } from '../../database/database.service';

import { RatingLinksService } from './ratings-links.service';
import { RatingsLimiter } from './ratings-limiter';
import { APP } from './ratings.constants';

const TICK_MS = 60 * 1000;
const PATTERN_EVERY_TICKS = 30;

/*
 * RTG jobs from a plain timer (no queue), every minute, never overlapping:
 *  - a rating link for every paid order (so the receipt always has one)
 *  - the SMS with the link for branches that switched dispatch on (consent only)
 *  - every 30 min: identical comments from different devices within 24 h are
 *    flagged together for manual review (FR-RTG-011)
 */
@Injectable()
export class RatingsJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(RatingsJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticks = 0;

  constructor(
    private readonly links: RatingLinksService,
    private readonly limiter: RatingsLimiter,
    private readonly databaseService: DatabaseService,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.running) return;

    this.running = true;
    this.ticks += 1;

    try {
      await this.links.autoCreate();
    } catch (error) {
      this.logger.error(`Rating link job failed: ${String(error)}`);
    }

    try {
      await this.links.dispatchPending();
    } catch (error) {
      this.logger.error(`Rating dispatch job failed: ${String(error)}`);
    }

    if (this.ticks % PATTERN_EVERY_TICKS === 0) {
      try {
        await this.flagDuplicateComments();
        this.limiter.sweep();
      } catch (error) {
        this.logger.error(`Rating pattern job failed: ${String(error)}`);
      }
    }

    this.running = false;
  }

  /* the same comment (3+ times, 2+ devices) in the last 24 h: flag all of them for review */
  async flagDuplicateComments(): Promise<number> {
    const db = this.databaseService.getConnection();
    const result: { rows: { id: string }[] } = await db.raw(
      `WITH dup AS (
         SELECT lower(btrim(comment)) AS c
           FROM ${APP}.rtg_ratings
          WHERE comment IS NOT NULL
            AND length(btrim(comment)) >= 8
            AND status = 'published'
            AND server_received_at > now() - interval '24 hours'
          GROUP BY lower(btrim(comment))
         HAVING COUNT(*) >= 3
            AND COUNT(DISTINCT COALESCE(device_fingerprint, ip_address, id::text)) >= 2
       )
       UPDATE ${APP}.rtg_ratings r
          SET status = 'flagged', fraud_score = GREATEST(r.fraud_score, 60)
         FROM dup
        WHERE lower(btrim(r.comment)) = dup.c
          AND r.status = 'published'
          AND r.server_received_at > now() - interval '24 hours'
      RETURNING r.id`,
    );

    for (const row of result.rows) {
      await db('rtg_flags').withSchema(APP).insert({
        rating_id: row.id,
        flag_reason: 'duplicate_comment',
      });
    }

    return result.rows.length;
  }
}
