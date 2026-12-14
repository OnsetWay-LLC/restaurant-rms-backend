import { Controller, Get, UseGuards } from '@nestjs/common';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { CentralActivationConfig } from './central-activation.config';
import { CentralLicenseReader } from './central-license.reader';

const DAY_MS = 86_400_000;

/*
 * GET /license/status: what the frontend shows (banner, expiry, limits).
 * Any signed-in user may read it; no permission code, like /me/guides.
 */
@Controller('license')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class LicenseStatusController {
  constructor(
    private readonly config: CentralActivationConfig,
    private readonly reader: CentralLicenseReader,
  ) {}

  @Get('status')
  async status() {
    if (!this.config.enabled) {
      return { mode: 'local', enforced: false, has_license: false };
    }

    const snapshot = await this.reader.snapshot();
    const { license, evaluation } = snapshot;

    if (!license || !evaluation) {
      return {
        mode: 'central',
        enforced: true,
        has_license: false,
        state: 'no_license',
        read_only: true,
        banner: true,
      };
    }

    const p = license.payload;
    const daysLeft = Math.ceil(
      (Date.parse(p.subscription.expires_at) - Date.now()) / DAY_MS,
    );

    return {
      mode: 'central',
      enforced: evaluation.enforcement_mode === 'enforce',
      has_license: true,
      state: evaluation.state,
      read_only: evaluation.read_only,
      banner: evaluation.banner,
      enforcement: {
        mode: p.enforcement.mode,
        enforce_from: p.enforcement.enforce_from,
      },
      status: p.status,
      plan: p.subscription.plan,
      billing_period: p.subscription.billing_period,
      starts_at: p.subscription.starts_at,
      expires_at: p.subscription.expires_at,
      grace_ends_at: evaluation.grace_ends_at,
      days_left: daysLeft,
      limits: p.limits,
      license_version: license.version,
      last_refresh_ok_at: snapshot.last_refresh_ok_at,
      offline_deadline: evaluation.offline_deadline,
    };
  }
}
