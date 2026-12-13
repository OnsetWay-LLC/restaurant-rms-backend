import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { DatabaseService } from '../../database/database.service';

import { MenuChangesService } from './menu-changes.service';

const S = 'app';
const TICK_MS = 60_000;

/*
 * A6: an item switched off (86) with auto_reset_at, or a modifier option
 * switched off with expires_at, comes back by itself when the time passes.
 * Nobody calls the API then, so this job notices the moment and bumps the
 * menu version for that branch (the live stream sends menu.changed).
 */
@Injectable()
export class MenuExpiryJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(MenuExpiryJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private last = new Date();

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly changes: MenuChangesService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;

    this.timer = setInterval(() => {
      void this.tick();
    }, TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.running) return;

    this.running = true;

    const from = this.last;
    const to = new Date();

    try {
      const db = this.databaseService.getConnection();
      const suspensions = await db('mnu_item_suspensions')
        .withSchema(S)
        .where('auto_reset_at', '>', from)
        .where('auto_reset_at', '<=', to)
        .distinct<{ branch_id: string }[]>('branch_id');
      const options = await db('mnu_modifier_option_branch_overrides')
        .withSchema(S)
        .where('expires_at', '>', from)
        .where('expires_at', '<=', to)
        .distinct<{ branch_id: string }[]>('branch_id');
      const branches = new Set(
        [...suspensions, ...options].map((row) => row.branch_id),
      );

      for (const branchId of branches) {
        await this.changes.touch(branchId);
      }

      this.last = to;
    } catch (error) {
      this.logger.error(
        `Menu expiry job failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.running = false;
    }
  }
}
