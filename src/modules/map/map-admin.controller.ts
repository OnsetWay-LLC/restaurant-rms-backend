import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  TestConnectionDto,
  UpdateMapSettingsDto,
  UpdateProviderConfigDto,
  UpdateRetentionPolicyDto,
} from './dto/map.dto';
import { MapJobsService } from './jobs/map-jobs.service';
import type { MapSettingsRow } from './map.types';
import { MapProviderService } from './providers/map-provider.service';
import { MapSettingsService } from './settings/map-settings.service';

function providerConfigOf(s: MapSettingsRow) {
  return {
    primary_provider: s.primary_provider,
    fallback_provider: s.fallback_provider,
    geocode_daily_quota: s.geocode_daily_quota,
    routing_daily_quota: s.routing_daily_quota,
    geocode_cache_days: s.geocode_cache_days,
    country_default: s.country_default,
    detour_factor: Number(s.detour_factor),
    avg_speed_kmh: Number(s.avg_speed_kmh),
  };
}

function retentionOf(s: MapSettingsRow) {
  return {
    location_retention_days: s.location_retention_days,
    trail_retention_days: s.trail_retention_days,
  };
}

@Controller('map')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class MapAdminController {
  constructor(
    private readonly settings: MapSettingsService,
    private readonly providers: MapProviderService,
    private readonly jobs: MapJobsService,
  ) {}

  /* ---------- FR-MAP-001 provider config ---------- */

  @Get('provider-config')
  @RequirePermission('map.provider.view', { scope: 'any' })
  async getProviderConfig() {
    return {
      ...providerConfigOf(await this.settings.get()),
      installed_providers: this.providers.codes(),
    };
  }

  @Patch('provider-config')
  @RequirePermission('map.provider.manage', { scope: 'any' })
  async patchProviderConfig(
    @Body() dto: UpdateProviderConfigDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    const unknown = [dto.primary_provider, dto.fallback_provider].find(
      (c) => typeof c === 'string' && !this.providers.has(c),
    );

    if (unknown) {
      throw new UnprocessableEntityException({
        code: 'MAP_PROVIDER_NOT_INSTALLED',
        message: `Provider "${unknown}" is not installed.`,
      });
    }

    const next = await this.settings.update(dto, user.claims.sub);

    return {
      ...providerConfigOf(next),
      installed_providers: this.providers.codes(),
    };
  }

  @Post('provider-config/test-connection')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('map.provider.manage', { scope: 'any' })
  testConnection(@Body() dto: TestConnectionDto) {
    return this.providers.testConnection(dto.provider);
  }

  /* ---------- health / fallback ---------- */

  @Get('provider-health')
  @RequirePermission('map.provider.view', { scope: 'any' })
  async health() {
    const s = await this.settings.get();

    return {
      quotas: {
        geocode_daily_quota: s.geocode_daily_quota,
        routing_daily_quota: s.routing_daily_quota,
      },
      providers: await this.providers.health(),
    };
  }

  @Post('provider-health/:code/reset')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('map.provider.manage', { scope: 'any' })
  reset(@Param('code') code: string) {
    return { code, reset: this.providers.resetBreaker(code) };
  }

  /* FR-MAP-017: the frontend polls this every 30 s */
  @Get('fallback-status')
  @RequirePermission('map.geocode.use', { scope: 'any' })
  fallbackStatus() {
    return this.providers.isMapLess();
  }

  @Get('tile-config')
  @RequirePermission('map.geocode.use', { scope: 'any' })
  async tileConfig() {
    const s = await this.settings.get();
    const fb = await this.providers.isMapLess();

    return {
      provider: s.primary_provider,
      tiles_url_template: null,
      attribution:
        s.primary_provider === 'mock'
          ? 'Built-in offline provider - no tiles'
          : s.primary_provider,
      map_less: fb.map_less,
    };
  }

  /* ---------- settings / retention ---------- */

  @Get('settings')
  @RequirePermission('map.provider.view', { scope: 'any' })
  getSettings() {
    return this.settings.get();
  }

  @Patch('settings')
  @RequirePermission('map.provider.manage', { scope: 'any' })
  patchSettings(
    @Body() dto: UpdateMapSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.settings.update(dto, user.claims.sub);
  }

  @Get('retention-policy')
  @RequirePermission('map.provider.view', { scope: 'any' })
  async getRetention() {
    return retentionOf(await this.settings.get());
  }

  @Patch('retention-policy')
  @RequirePermission('map.retention.manage', { scope: 'any' })
  async patchRetention(
    @Body() dto: UpdateRetentionPolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return retentionOf(await this.settings.update(dto, user.claims.sub));
  }

  @Post('retention/run')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('map.retention.manage', { scope: 'any' })
  runRetention() {
    return this.jobs.runRetention();
  }
}
