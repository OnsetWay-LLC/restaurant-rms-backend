import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { ClarityService } from './clarity.service';
import { ExecutionService } from './execution.service';
import { PlansService } from './plans.service';
import { RecipeChangeService } from './recipe-change.service';

const TICK_MS = 15 * 60 * 1000;

/*
 * Plain timer (no queue): once a day it reminds unfrozen plans, publishes
 * the scheduled recipe changes, evaluates release monitoring and yield
 * alerts and escalates stale improvement actions.
 */
@Injectable()
export class PlanningJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(PlanningJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private lastDaily = '';

  constructor(
    private readonly plans: PlansService,
    private readonly changes: RecipeChangeService,
    private readonly execution: ExecutionService,
    private readonly clarity: ClarityService,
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
    const day = new Date().toISOString().slice(0, 10);

    if (this.lastDaily === day) return;

    this.lastDaily = day;

    const steps: [string, () => Promise<number>][] = [
      ['unfrozen plans', () => this.plans.remindUnfrozen()],
      ['scheduled publishes', () => this.changes.runScheduledPublishes()],
      ['release monitoring', () => this.changes.evaluateMonitoring()],
      ['yield alerts', () => this.execution.evaluateYieldAlerts()],
      ['action escalation', () => this.clarity.escalateStale()],
    ];

    for (const [name, run] of steps) {
      try {
        await run();
      } catch (error) {
        this.logger.error(
          `PPL daily job "${name}" failed: ${(error as Error).message}`,
        );
      }
    }
  }
}
