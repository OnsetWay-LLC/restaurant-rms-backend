import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  CreateCountryPackDto,
  CreateProviderDto,
  ListProvidersQueryDto,
  MethodsQueryDto,
  PhoneNormalizeDto,
  PublishPackDto,
  UpdateCountryPackDto,
  UpdateProviderDto,
} from './dto/geo.dto';
import { GeoService } from './geo.service';
import type {
  BranchPackView,
  CountryPackRow,
  CountryPackVersionRow,
  PaymentMethodEntry,
  PaymentProviderRow,
  PhoneNormalized,
  ReadinessRow,
} from './geo.types';

/* static paths first ("readiness", "phone", "branches") so ":code" never swallows them */
@Controller('geo')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class GeoController {
  constructor(private readonly geo: GeoService) {}

  @Get('countries')
  @RequirePermission('geo.pack.view', { scope: 'any' })
  list(@Query('status') status?: string): Promise<CountryPackRow[]> {
    return this.geo.list(
      status === 'draft' || status === 'published' ? status : undefined,
    );
  }

  @Get('readiness')
  @RequirePermission('geo.pack.view', { scope: 'any' })
  readiness(): Promise<ReadinessRow[]> {
    return this.geo.readiness();
  }

  @Get('branches/:branchId/pack')
  @RequirePermission('geo.pack.view', { scope: 'any' })
  forBranch(
    @Param('branchId', ParseUUIDPipe) branchId: string,
  ): Promise<BranchPackView> {
    return this.geo.forBranch(branchId);
  }

  @Post('phone/normalize')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('geo.pack.view', { scope: 'any' })
  phone(@Body() dto: PhoneNormalizeDto): Promise<PhoneNormalized> {
    return this.geo.normalizePhone(dto);
  }

  @Get('countries/:code')
  @RequirePermission('geo.pack.view', { scope: 'any' })
  get(@Param('code') code: string): Promise<CountryPackRow> {
    return this.geo.get(code);
  }

  @Get('countries/:code/versions')
  @RequirePermission('geo.pack.view', { scope: 'any' })
  versions(@Param('code') code: string): Promise<CountryPackVersionRow[]> {
    return this.geo.versions(code);
  }

  @Post('countries')
  @RequirePermission('geo.pack.manage', { scope: 'any' })
  create(
    @Body() dto: CreateCountryPackDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CountryPackRow> {
    return this.geo.create(dto, user.claims.sub);
  }

  @Patch('countries/:code')
  @RequirePermission('geo.pack.manage', { scope: 'any' })
  update(
    @Param('code') code: string,
    @Body() dto: UpdateCountryPackDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CountryPackRow> {
    return this.geo.update(code, dto, user.claims.sub);
  }

  @Post('countries/:code/actions/publish')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('geo.pack.publish', { scope: 'any' })
  publish(
    @Param('code') code: string,
    @Body() dto: PublishPackDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CountryPackRow> {
    return this.geo.publish(code, dto, user.claims.sub);
  }

  @Post('countries/:code/actions/unpublish')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('geo.pack.publish', { scope: 'any' })
  unpublish(
    @Param('code') code: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CountryPackRow> {
    return this.geo.unpublish(code, user.claims.sub);
  }

  /* ---------------- payment provider registry ---------------- */

  @Get('payment-providers')
  @RequirePermission('geo.payment_provider.view', { scope: 'any' })
  providers(
    @Query() query: ListProvidersQueryDto,
  ): Promise<PaymentProviderRow[]> {
    return this.geo.providers(query);
  }

  @Get('payment-methods')
  @RequirePermission('geo.payment_provider.view', { scope: 'any' })
  methods(@Query() query: MethodsQueryDto): Promise<{
    country_code: string;
    methods: (PaymentMethodEntry & { provider_codes: string[] })[];
  }> {
    return this.geo.methods(query.country_code);
  }

  @Post('payment-providers')
  @RequirePermission('geo.payment_provider.manage', { scope: 'any' })
  createProvider(
    @Body() dto: CreateProviderDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PaymentProviderRow> {
    return this.geo.createProvider(dto, user.claims.sub);
  }

  @Patch('payment-providers/:code')
  @RequirePermission('geo.payment_provider.manage', { scope: 'any' })
  updateProvider(
    @Param('code') code: string,
    @Body() dto: UpdateProviderDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PaymentProviderRow> {
    return this.geo.updateProvider(code, dto, user.claims.sub);
  }
}
