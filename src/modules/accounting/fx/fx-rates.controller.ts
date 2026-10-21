import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  CreateExchangeRateDto,
  ListExchangeRatesQueryDto,
  ResolveRateQueryDto,
  UpdateFxSettingsDto,
} from './dto/fx.dto';
import { FxRatesService } from './fx-rates.service';
import type {
  ExchangeRate,
  ExchangeRatePage,
  FetchResult,
  FxStatus,
  ResolvedRate,
} from './fx.types';

/*
 * FR-ORG-019 — exchange rates (head office only).
 */
@Controller('organization/exchange-rates')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class FxRatesController {
  constructor(private readonly service: FxRatesService) {}

  @Get()
  @RequirePermission('org.fx_rate.view', { scope: 'tenant' })
  list(@Query() query: ListExchangeRatesQueryDto): Promise<ExchangeRatePage> {
    return this.service.list(query);
  }

  @Get('resolve')
  @RequirePermission('org.fx_rate.view', { scope: 'tenant' })
  resolve(@Query() query: ResolveRateQueryDto): Promise<ResolvedRate> {
    return this.service.resolveQuery(query);
  }

  @Get('status')
  @RequirePermission('org.fx_rate.view', { scope: 'tenant' })
  status(): Promise<FxStatus> {
    return this.service.status();
  }

  @Put('settings')
  @RequirePermission('org.fx_rate.manage', { scope: 'tenant' })
  updateSettings(@Body() dto: UpdateFxSettingsDto): Promise<FxStatus> {
    return this.service.updateSettings(dto);
  }

  @Post('fetch')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('org.fx_rate.manage', { scope: 'tenant' })
  fetch(@CurrentUser() user: AuthenticatedUserContext): Promise<FetchResult> {
    return this.service.fetchRates(user.claims.sub);
  }

  @Post()
  @RequirePermission('org.fx_rate.manage', { scope: 'tenant' })
  create(
    @Body() dto: CreateExchangeRateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ExchangeRate> {
    return this.service.create(dto, user.claims.sub);
  }

  @Delete(':id')
  @RequirePermission('org.fx_rate.manage', { scope: 'tenant' })
  remove(@Param('id', ParseUUIDPipe) id: string): Promise<{ deleted: true }> {
    return this.service.remove(id);
  }
}
