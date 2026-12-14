import { Injectable } from '@nestjs/common';

import { CentralLicenseRepository } from './central-license.repository';
import { evaluateLicense } from './central-license-state';
import type { LicenseEvaluation } from './central-license-state';
import type { StoredLicense } from './central-license.types';

export interface LicenseSnapshot {
  license: StoredLicense | null;
  /* null = no license has been delivered yet */
  evaluation: LicenseEvaluation | null;
  last_refresh_ok_at: Date | null;
}

const TTL_MS = 5_000;

/*
 * The one place that answers "what is the license state right now?".
 * Every decision (read-only lock, status screen, limits) goes through it.
 * The answer is cached for a few seconds, because the read-only guard asks
 * on every write; a new license clears the cache at once.
 */
@Injectable()
export class CentralLicenseReader {
  private cached: { at: number; value: LicenseSnapshot } | null = null;

  constructor(private readonly repository: CentralLicenseRepository) {}

  invalidate(): void {
    this.cached = null;
  }

  async snapshot(): Promise<LicenseSnapshot> {
    const now = Date.now();

    if (this.cached && now - this.cached.at < TTL_MS) {
      return this.cached.value;
    }

    const license = (await this.repository.findCurrent()) ?? null;
    const state = await this.repository.getState();
    const lastRefresh = state?.last_refresh_ok_at ?? null;

    const value: LicenseSnapshot = {
      license,
      last_refresh_ok_at: lastRefresh,
      evaluation: license
        ? evaluateLicense(license.payload, lastRefresh, new Date(now))
        : null,
    };

    this.cached = { at: now, value };

    return value;
  }
}
