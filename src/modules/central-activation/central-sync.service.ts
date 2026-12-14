import { Injectable, Logger } from '@nestjs/common';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';

import { CentralActivationConfig } from './central-activation.config';
import { CentralClient } from './central-client';
import { CentralLicenseRepository } from './central-license.repository';
import { CentralLicenseService } from './central-license.service';
import { CentralLimitsService } from './central-limits.service';
import { CentralProvisioningService } from './central-provisioning.service';

const TICK_MS = 5 * 60_000;
const DEFAULT_REFRESH_MINUTES = 360;

export interface RefreshResult {
  ok: boolean;
  outcome: 'updated' | 'unchanged' | 'failed' | 'skipped';
  detail?: string;
}

/*
 * RMS -> Central, on a timer:
 *   - pull the license every refresh_interval_minutes (default 6 h). A
 *     200 or a 304 restarts the offline clock; a failure does not.
 *   - report usage (users / branches / warehouses) after each pull.
 * Only in central mode with the URL and the OUT keys set.
 */
@Injectable()
export class CentralSyncService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(CentralSyncService.name);
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(
    private readonly config: CentralActivationConfig,
    private readonly client: CentralClient,
    private readonly licenseRepository: CentralLicenseRepository,
    private readonly licenses: CentralLicenseService,
    private readonly limits: CentralLimitsService,
    private readonly provisioning: CentralProvisioningService,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.outboundReady) return;

    this.timer = setInterval(() => void this.tick(false), TICK_MS);
    this.timer.unref();
    setTimeout(() => void this.tick(false), 30_000).unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /* force = true: ignore the interval (the "refresh now" button). */
  async tick(force: boolean): Promise<RefreshResult> {
    if (!this.config.outboundReady) {
      return { ok: false, outcome: 'skipped', detail: 'not_configured' };
    }

    if (this.busy) {
      return { ok: false, outcome: 'skipped', detail: 'busy' };
    }

    this.busy = true;

    try {
      if (!force && !(await this.due())) {
        return { ok: true, outcome: 'skipped', detail: 'not_due' };
      }

      const result = await this.refresh();

      if (result.ok) await this.reportUsage();

      return result;
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'unknown_error';

      this.logger.warn(`Central sync failed: ${detail}`);
      await this.licenseRepository.markRefreshFailed(detail);

      return { ok: false, outcome: 'failed', detail };
    } finally {
      this.busy = false;
    }
  }

  private async due(): Promise<boolean> {
    const state = await this.licenseRepository.getState();
    const current = await this.licenseRepository.findCurrent();
    const minutes =
      current?.payload.connectivity.refresh_interval_minutes ??
      DEFAULT_REFRESH_MINUTES;

    const last = state?.last_refresh_attempt_at;

    return !last || Date.now() - new Date(last).getTime() >= minutes * 60_000;
  }

  private async refresh(): Promise<RefreshResult> {
    const ref = await this.provisioning.boundTenantRef();

    if (!ref) return { ok: false, outcome: 'skipped', detail: 'no_tenant' };

    const current = await this.licenseRepository.findCurrent();
    const have = current ? `?have_version=${current.version}` : '';
    const response = await this.client.get(`/licenses/${ref}/current${have}`);

    if (response.status === 304) {
      await this.licenseRepository.markRefreshOk();

      return { ok: true, outcome: 'unchanged' };
    }

    const token = (response.body as { license?: unknown } | null)?.license;

    if (response.ok && typeof token === 'string') {
      try {
        await this.licenses.receive(ref, token);
      } catch (error) {
        const stale =
          error instanceof Error && /not newer/i.test(error.message);

        if (!stale && !this.isStale(error)) throw error;
      }

      await this.licenseRepository.markRefreshOk();

      return { ok: true, outcome: 'updated' };
    }

    const detail = `HTTP ${response.status}`;

    await this.licenseRepository.markRefreshFailed(detail);

    return { ok: false, outcome: 'failed', detail };
  }

  private isStale(error: unknown): boolean {
    const body = (
      error as { getResponse?: () => unknown } | null
    )?.getResponse?.();

    return (
      typeof body === 'object' &&
      body !== null &&
      (body as { code?: unknown }).code === 'license_stale'
    );
  }

  private async reportUsage(): Promise<void> {
    const ref = await this.provisioning.boundTenantRef();

    if (!ref) return;

    const usage = await this.limits.usage();
    const response = await this.client.post(
      `/tenants/${ref}/usage-reports`,
      usage,
    );

    if (!response.ok) {
      this.logger.warn(`Usage report answered ${response.status}`);
    }
  }
}
