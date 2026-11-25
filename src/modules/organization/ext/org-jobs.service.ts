import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';

import { AccountRequestsService } from './account-requests/account-requests.service';
import { ActivationService } from './activation/activation.service';
import { addDays, restaurantToday } from './common/org.util';
import { IntercompanyService } from './intercompany/intercompany.service';
import { PeriodClosureService } from './period-close/period-close.service';
import { PoliciesService } from './policies/policies.service';
import { RestructureService } from './restructure/restructure.service';
import { OrgSettingsService } from './settings/org-settings.service';
import { TaxIdentitiesService } from './tax-identities/tax-identities.service';

const TICK_MS = 15 * 60 * 1000;

/*
 * Plain timer (no queue) like the CRM / quality jobs. Every tick:
 * overdue account requests are escalated (once each). Once per restaurant
 * day: scheduled restructures that came due are applied, activations that
 * ended expire (and the ones about to end are announced), approved policy
 * overrides past their end date expire, tax identities about to end are
 * announced. Once per month, on the configured day: the intercompany
 * reconciliation of the previous month. Disabled with ORG_JOBS_DISABLED=true.
 */
@Injectable()
export class OrgJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(OrgJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private lastDaily = '';
  private running = false;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly requests: AccountRequestsService,
    private readonly activations: ActivationService,
    private readonly restructure: RestructureService,
    private readonly policies: PoliciesService,
    private readonly taxIdentities: TaxIdentitiesService,
    private readonly intercompany: IntercompanyService,
    private readonly settings: OrgSettingsService,
    private readonly periodClosures: PeriodClosureService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.ORG_JOBS_DISABLED === 'true') return;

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

    try {
      await this.requests.escalateOverdue();

      const today = await restaurantToday(this.databaseService.getConnection());

      if (this.lastDaily === today) return;

      this.lastDaily = today;

      await this.restructure.applyDue();
      await this.activations.runDaily();
      await this.policies.expireDue();
      await this.taxIdentities.notifyExpiring();
      await this.periodClosures.notifyOverdue();
      await this.monthlyReconciliation(today);
    } catch (error) {
      this.logger.error(
        `ORG job failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.running = false;
    }
  }

  private async monthlyReconciliation(today: string): Promise<void> {
    const settings = await this.settings.get();
    const month = today.slice(0, 7);

    if (
      !settings.ic_auto_reconcile ||
      settings.last_reconcile_month === month ||
      Number(today.slice(8, 10)) < settings.ic_reconcile_day
    ) {
      return;
    }

    const firstOfThisMonth = `${month}-01`;
    const lastOfPrevious = addDays(firstOfThisMonth, -1);
    const firstOfPrevious = `${lastOfPrevious.slice(0, 7)}-01`;

    await this.intercompany.reconcile(
      firstOfPrevious,
      lastOfPrevious,
      null,
      `auto-${lastOfPrevious.slice(0, 7)}`,
      null,
      null,
    );

    await this.settings.markReconciled(month);
  }
}
