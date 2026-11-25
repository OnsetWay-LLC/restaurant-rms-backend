import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { TrfEscalationService } from './trf-escalation.service';
import { TrfRecurringService } from './trf-recurring.service';
import { TrfSuggestionsService } from './trf-suggestions.service';

const TICK_MS = 15 * 60 * 1000;

/*
 * Plain timer (no queue), same pattern as the CRM / accounting jobs:
 * escalation of stuck approvals and variances (FR-TRF-016), recurring
 * transfers that are due (FR-TRF-025), reorder suggestions (FR-TRF-028).
 * Each step is idempotent, so a restart or a second tick does no harm.
 */
@Injectable()
export class TrfJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(TrfJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly escalation: TrfEscalationService,
    private readonly recurring: TrfRecurringService,
    private readonly suggestions: TrfSuggestionsService,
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
    if (this.running) {
      return;
    }

    this.running = true;

    try {
      await this.safely('escalation', () => this.escalation.run());
      await this.safely('recurring', () => this.recurring.runDue());
      await this.safely('suggestions', () => this.suggestions.generate());
    } finally {
      this.running = false;
    }
  }

  private async safely(
    name: string,
    step: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await step();
    } catch (error) {
      this.logger.error(`Transfer job "${name}" failed: ${String(error)}`);
    }
  }
}
