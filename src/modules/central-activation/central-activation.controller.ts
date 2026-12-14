import {
  Body,
  Controller,
  Get,
  HttpCode,
  Ip,
  Param,
  Post,
  Put,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request, Response } from 'express';

import { CentralActivationConfig } from './central-activation.config';
import { CentralActivationRepository } from './central-activation.repository';
import { CentralHandoffService } from './central-handoff.service';
import { CentralIdempotencyService } from './central-idempotency.service';
import { CentralLicenseService } from './central-license.service';
import { CentralLimitsService } from './central-limits.service';
import { CentralNoticeService } from './central-notice.service';
import {
  parseLimitChange,
  parseNotice,
  parseProvision,
  parseTenantRef,
} from './central-parsers';
import { CentralProblemFilter, problem } from './central-problem';
import { CentralProvisioningService } from './central-provisioning.service';
import { CentralSignatureGuard } from './central-signature.guard';
import { PushLicenseDto } from './dto/push-license.dto';

const CONTRACT_VERSION = '1.0.0';
const CATALOG_VERSION = '1';

/*
 * Product API of the Central Activation contract (/api/v1/internal/v1/...).
 * Not for the frontend: no JWT, the caller is Central and proves it with the
 * HMAC signature (except /health and /mode, which are public by contract).
 * Errors are application/problem+json.
 */
@Controller('internal/v1')
@UseFilters(CentralProblemFilter)
export class CentralActivationController {
  constructor(
    private readonly config: CentralActivationConfig,
    private readonly repository: CentralActivationRepository,
    private readonly idempotency: CentralIdempotencyService,
    private readonly licenses: CentralLicenseService,
    private readonly provisioning: CentralProvisioningService,
    private readonly limits: CentralLimitsService,
    private readonly notices: CentralNoticeService,
    private readonly handoff: CentralHandoffService,
  ) {}

  @Get('health')
  async health() {
    return {
      product: this.config.productCode,
      contract_version: CONTRACT_VERSION,
      mode: this.config.mode,
      license_public_keys: await this.repository.listSigningKeyIds(),
    };
  }

  /* Which activation flow is live, so front ends know where to send people. */
  @Get('mode')
  mode() {
    const central = this.config.enabled;

    return {
      mode: this.config.mode,
      product: this.config.productCode,
      portal_url: central ? this.config.portalUrl : null,
      admin_url: central ? this.config.adminUrl : null,
    };
  }

  /* Signed round trip: proves the key id, the secret and the clocks match. */
  @Get('ping')
  @UseGuards(CentralSignatureGuard)
  ping() {
    return { ok: true, time: new Date().toISOString() };
  }

  /* Plans only (no modules / activities), like Salon. */
  @Get('catalog')
  @UseGuards(CentralSignatureGuard)
  catalog() {
    return { catalog_version: CATALOG_VERSION, activities: [], modules: [] };
  }

  /*
   * Asynchronous: 202 while it runs, 200 once done (also for a repeat of
   * a request that already succeeded). The result goes to Central by
   * callback.
   */
  /*
   * Owner coming from Central's portal. Public by contract (the signed,
   * single-use token is the credential); 10 tries a minute.
   */
  @Post('handoff/exchange')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  exchange(@Body() body: Record<string, unknown>, @Ip() ip: string) {
    return this.handoff.exchange(body?.token, ip);
  }

  @Post('tenants')
  @UseGuards(CentralSignatureGuard)
  async provision(
    @Body() body: Record<string, unknown>,
    @Req() req: RawBodyRequest<Request>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.idempotency.run(req, async () => {
      const answer = await this.provisioning.request(parseProvision(body));

      return { status: answer.status, body: answer.body };
    });

    res.status(result.status);

    return result.body;
  }

  @Get('tenants/:tenantRef/provisioning')
  @UseGuards(CentralSignatureGuard)
  provisioningStatus(@Param('tenantRef') tenantRef: string) {
    return this.provisioning.statusOf(parseTenantRef(tenantRef));
  }

  /*
   * Central delivers a license (renewal, plan change, suspension, limits).
   * 200 = stored, or an identical re-delivery. 409 license_stale, 422
   * license_invalid.
   */
  @Put('tenants/:tenantRef/license')
  @UseGuards(CentralSignatureGuard)
  async pushLicense(
    @Param('tenantRef') tenantRef: string,
    @Body() body: PushLicenseDto,
    @Req() req: RawBodyRequest<Request>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const ref = parseTenantRef(tenantRef);

    const result = await this.idempotency.run(req, async () => ({
      status: 200,
      body: await this.licenses.receive(ref, body.license),
    }));

    res.status(result.status);

    return result.body;
  }

  /* Dry run of a downgrade: what would have to be paused. */
  @Post('tenants/:tenantRef/limits/preview')
  @HttpCode(200)
  @UseGuards(CentralSignatureGuard)
  async previewLimits(
    @Param('tenantRef') tenantRef: string,
    @Body() body: Record<string, unknown>,
  ) {
    await this.provisioning.assertTenant(parseTenantRef(tenantRef));

    const change = parseLimitChange(body);
    const plan = await this.limits.preview(change.limits, change.keep);

    if (!plan.ok) {
      throw problem(
        422,
        'validation_failed',
        'Choose what to keep for the new limits.',
        plan.errors,
      );
    }

    return {
      ok: true,
      to_pause: plan.to_pause,
      keep: Object.keys(plan.keep).length > 0 ? plan.keep : null,
      errors: {},
    };
  }

  /* Applies a due downgrade (after payment / at the period end). */
  @Post('tenants/:tenantRef/limits/enforce')
  @HttpCode(200)
  @UseGuards(CentralSignatureGuard)
  async enforceLimits(
    @Param('tenantRef') tenantRef: string,
    @Body() body: Record<string, unknown>,
    @Req() req: RawBodyRequest<Request>,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.provisioning.assertTenant(parseTenantRef(tenantRef));

    const change = parseLimitChange(body);

    const result = await this.idempotency.run(req, async () => {
      const done = await this.limits.enforce(change.limits, change.keep);

      return {
        status: 200,
        body: {
          ok: true,
          to_pause: done.plan.to_pause,
          keep: Object.keys(done.plan.keep).length > 0 ? done.plan.keep : null,
          paused: done.paused,
          errors: {},
        },
      };
    });

    res.status(result.status);

    return result.body;
  }

  @Get('tenants/:tenantRef/usage')
  @UseGuards(CentralSignatureGuard)
  async usage(@Param('tenantRef') tenantRef: string) {
    await this.provisioning.assertTenant(parseTenantRef(tenantRef));

    return this.limits.usage();
  }

  @Get('storage-usage')
  @UseGuards(CentralSignatureGuard)
  async storageUsage() {
    const usage = await this.limits.usage();
    const ref = await this.provisioning.boundTenantRef();

    return {
      data: ref
        ? [
            {
              tenant_ref: ref,
              storage_bytes: usage.storage_bytes,
              database_bytes: usage.database_bytes,
            },
          ]
        : [],
      meta: {},
    };
  }

  @Post('tenants/:tenantRef/notifications')
  @HttpCode(202)
  @UseGuards(CentralSignatureGuard)
  async notify(
    @Param('tenantRef') tenantRef: string,
    @Body() body: Record<string, unknown>,
  ) {
    const ref = parseTenantRef(tenantRef);

    await this.provisioning.assertTenant(ref);

    return this.notices.deliver(ref, parseNotice(body));
  }
}
