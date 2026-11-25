import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import type { PageResult } from '../n7/n7.common';

import { DepreciationService } from './depreciation.service';
import { DisposalsService } from './disposals.service';
import {
  AdjustAssetCostDto,
  CreateFaCategoryDto,
  CreateFixedAssetDto,
  DisposalDecisionDto,
  DisposeAssetDto,
  ForecastReportQueryDto,
  ListDisposalsQueryDto,
  ListFaCategoriesQueryDto,
  ListFixedAssetsQueryDto,
  ListRunsQueryDto,
  RegisterReportQueryDto,
  RunDepreciationDto,
  UpdateFaCategoryDto,
  UpdateFaSettingsDto,
  UpdateFixedAssetDto,
} from './dto/fixed-assets.dto';
import { FixedAssetsService } from './fixed-assets.service';
import type {
  DepreciationRunResult,
  DepreciationRunRow,
  DisposalRow,
  DisposalView,
  FaCategory,
  FaSettings,
  FixedAssetDetail,
  FixedAssetView,
  ForecastRow,
  RegisterReport,
  ScheduleRowView,
} from './fixed-assets.types';

/*
 * FR-ACC-023 - fixed assets. Static segments (categories, settings,
 * depreciation-runs, disposals, reports) are declared before ":id".
 */
@Controller('accounting/fixed-assets')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class FixedAssetsController {
  constructor(
    private readonly service: FixedAssetsService,
    private readonly depreciation: DepreciationService,
    private readonly disposals: DisposalsService,
  ) {}

  /* ----- categories ----- */

  @Get('categories')
  @RequirePermission('acc.fixed_asset.view', { scope: 'any' })
  listCategories(
    @Query() query: ListFaCategoriesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<FaCategory[]> {
    return this.service.listCategories(query, user);
  }

  @Post('categories')
  @RequirePermission('acc.fixed_asset.configure', { scope: 'any' })
  createCategory(
    @Body() dto: CreateFaCategoryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<FaCategory> {
    return this.service.createCategory(dto, user);
  }

  @Patch('categories/:id')
  @RequirePermission('acc.fixed_asset.configure', { scope: 'any' })
  updateCategory(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateFaCategoryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<FaCategory> {
    return this.service.updateCategory(id, dto, user);
  }

  /* ----- settings ----- */

  @Get('settings')
  @RequirePermission('acc.fixed_asset.view', { scope: 'any' })
  getSettings(): Promise<FaSettings> {
    return this.service.getSettings();
  }

  @Patch('settings')
  @RequirePermission('acc.fixed_asset.depreciate', { scope: 'any' })
  updateSettings(
    @Body() dto: UpdateFaSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<FaSettings> {
    return this.service.updateSettings(dto, user);
  }

  /* ----- depreciation runs ----- */

  @Get('depreciation-runs')
  @RequirePermission('acc.fixed_asset.view', { scope: 'any' })
  listRuns(
    @Query() query: ListRunsQueryDto,
  ): Promise<PageResult<DepreciationRunRow>> {
    return this.depreciation.listRuns(query);
  }

  @Post('depreciation-runs')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.fixed_asset.depreciate', { scope: 'any' })
  runDepreciation(
    @Body() dto: RunDepreciationDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DepreciationRunResult> {
    return this.depreciation.run(dto, user, 'manual');
  }

  @Get('depreciation-runs/:id')
  @RequirePermission('acc.fixed_asset.view', { scope: 'any' })
  getRun(
    @Param('id', ParseUUIDPipe) id: string,
  ): ReturnType<DepreciationService['getRun']> {
    return this.depreciation.getRun(id);
  }

  /* ----- disposals ----- */

  @Get('disposals')
  @RequirePermission('acc.fixed_asset.view', { scope: 'any' })
  listDisposals(
    @Query() query: ListDisposalsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DisposalView[]> {
    return this.disposals.list(query, user);
  }

  @Post('disposals/:id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.fixed_asset.approve', { scope: 'any' })
  approveDisposal(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DisposalDecisionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DisposalRow> {
    return this.disposals.approve(id, dto, user);
  }

  @Post('disposals/:id/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.fixed_asset.approve', { scope: 'any' })
  rejectDisposal(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DisposalDecisionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DisposalRow> {
    return this.disposals.reject(id, dto, user);
  }

  @Post('disposals/:id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.fixed_asset.update', { scope: 'any' })
  cancelDisposal(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DisposalDecisionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DisposalRow> {
    return this.disposals.cancel(id, dto, user);
  }

  /* ----- reports ----- */

  @Get('reports/register')
  @RequirePermission('acc.fixed_asset.view', { scope: 'any' })
  register(
    @Query() query: RegisterReportQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RegisterReport> {
    return this.service.register(query, user);
  }

  @Get('reports/register/export')
  @RequirePermission('acc.fixed_asset.view', { scope: 'any' })
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async exportRegister(
    @Query() query: RegisterReportQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const file = await this.service.registerCsv(query, user);

    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${file.filename}"`,
    );

    return file.csv;
  }

  @Get('reports/forecast')
  @RequirePermission('acc.fixed_asset.view', { scope: 'any' })
  forecast(
    @Query() query: ForecastReportQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ForecastRow[]> {
    return this.service.forecast(query, user);
  }

  /* ----- assets ----- */

  @Get()
  @RequirePermission('acc.fixed_asset.view', { scope: 'any' })
  list(
    @Query() query: ListFixedAssetsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PageResult<FixedAssetView>> {
    return this.service.list(query, user);
  }

  @Post()
  @RequirePermission('acc.fixed_asset.create', { scope: 'any' })
  create(
    @Body() dto: CreateFixedAssetDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<FixedAssetDetail> {
    return this.service.create(dto, user);
  }

  @Get(':id')
  @RequirePermission('acc.fixed_asset.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<FixedAssetDetail> {
    return this.service.get(id, user);
  }

  @Patch(':id')
  @RequirePermission('acc.fixed_asset.update', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateFixedAssetDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<FixedAssetDetail> {
    return this.service.update(id, dto, user);
  }

  @Get(':id/schedule')
  @RequirePermission('acc.fixed_asset.view', { scope: 'any' })
  schedule(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ScheduleRowView[]> {
    return this.service.schedule(id, user);
  }

  @Post(':id/actions/adjust-cost')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.fixed_asset.update', { scope: 'any' })
  adjustCost(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdjustAssetCostDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<FixedAssetDetail> {
    return this.service.adjustCost(id, dto, user);
  }

  @Post(':id/actions/dispose')
  @RequirePermission('acc.fixed_asset.update', { scope: 'any' })
  dispose(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DisposeAssetDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DisposalRow> {
    return this.disposals.request(id, dto, user);
  }
}
