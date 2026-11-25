import {
  Body,
  Controller,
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
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  CancelTipDistributionDto,
  CreateTipDistributionDto,
  ListTipDistributionsQueryDto,
  TipSettingsQueryDto,
  UpdateTipSettingsDto,
} from './dto/tip-distribution.dto';
import { TipDistributionsService } from './tip-distributions.service';
import type {
  TipAllocation,
  TipPool,
  TipPoolDetail,
  TipSettings,
} from './tip-distributions.service';

/* FR-HRM-018 — tips / service charge distribution. */
@Controller('hr')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TipDistributionsController {
  constructor(private readonly tips: TipDistributionsService) {}

  @Get('tip-distribution-settings')
  @RequirePermission('hr.tip.view', { scope: 'any' })
  getSettings(
    @Query() query: TipSettingsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TipSettings> {
    return this.tips.getSettings(query.branch_id, scope);
  }

  @Put('tip-distribution-settings')
  @RequirePermission('hr.tip.manage', { scope: 'any' })
  updateSettings(
    @Body() dto: UpdateTipSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TipSettings> {
    return this.tips.updateSettings(dto, user.claims.sub, scope);
  }

  @Post('tip-distributions/preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.tip.view', { scope: 'any' })
  preview(
    @Body() dto: CreateTipDistributionDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{
    totals: { tips: string; service_charge: string; pool: string };
    method: 'equal' | 'by_hours_worked' | 'by_role_weight';
    allocations: TipAllocation[];
    warnings: string[];
  }> {
    return this.tips.preview(dto, scope);
  }

  @Get('tip-distributions')
  @RequirePermission('hr.tip.view', { scope: 'any' })
  list(
    @Query() query: ListTipDistributionsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{ items: TipPool[]; total: number; page: number; limit: number }> {
    return this.tips.list(query, scope);
  }

  @Post('tip-distributions')
  @RequirePermission('hr.tip.manage', { scope: 'any' })
  create(
    @Body() dto: CreateTipDistributionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TipPoolDetail> {
    return this.tips.create(dto, user.claims.sub, scope);
  }

  @Get('tip-distributions/:id')
  @RequirePermission('hr.tip.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TipPoolDetail> {
    return this.tips.detail(id, scope);
  }

  @Post('tip-distributions/:id/actions/recalculate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.tip.manage', { scope: 'any' })
  recalculate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TipPoolDetail> {
    return this.tips.recalculate(id, user.claims.sub, scope);
  }

  @Post('tip-distributions/:id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.tip.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TipPoolDetail> {
    return this.tips.approve(id, user.claims.sub, scope);
  }

  @Post('tip-distributions/:id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.tip.manage', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelTipDistributionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TipPoolDetail> {
    return this.tips.cancel(id, dto, user.claims.sub, scope);
  }
}
