import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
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

import { CostCenterReportService } from './cost-center-report.service';
import { CostCenterTagsService } from './cost-center-tags.service';
import { CostCentersService } from './cost-centers.service';
import type {
  CostCenter,
  CostCenterDefault,
  CostCenterLineRow,
  CostCenterNode,
  CostCenterReport,
  EntryTags,
} from './cost-centers.types';
import {
  ApplyDefaultsDto,
  CostCenterLinesQueryDto,
  CostCenterReportQueryDto,
  CreateCostCenterDto,
  ListCostCentersQueryDto,
  SetCostCenterDefaultDto,
  TagEntryLinesDto,
  UpdateCostCenterDto,
} from './dto/cost-centers.dto';

/*
 * N7_ACC - cost centres, defaults, line tagging and the profit / expense
 * report. Static routes are declared before ":id".
 */
@Controller('accounting/cost-centers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CostCentersController {
  constructor(
    private readonly service: CostCentersService,
    private readonly tags: CostCenterTagsService,
    private readonly reports: CostCenterReportService,
  ) {}

  @Get()
  @RequirePermission('acc.cost_center.view', { scope: 'any' })
  list(
    @Query() query: ListCostCentersQueryDto,
  ): Promise<CostCenter[] | CostCenterNode[]> {
    return this.service.list(query);
  }

  @Post()
  @RequirePermission('acc.cost_center.manage', { scope: 'any' })
  create(
    @Body() dto: CreateCostCenterDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CostCenter> {
    return this.service.create(dto, user);
  }

  /* ----- reports (before :id) ----- */

  @Get('report')
  @RequirePermission('acc.cost_center.report', { scope: 'any' })
  report(
    @Query() query: CostCenterReportQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CostCenterReport> {
    return this.reports.report(query, user);
  }

  @Get('report/export')
  @RequirePermission('acc.cost_center.report', { scope: 'any' })
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async exportReport(
    @Query() query: CostCenterReportQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const file = await this.reports.csv(query, user);

    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${file.filename}"`,
    );

    return file.csv;
  }

  /* ----- defaults ----- */

  @Get('defaults')
  @RequirePermission('acc.cost_center.view', { scope: 'any' })
  listDefaults(): Promise<CostCenterDefault[]> {
    return this.service.listDefaults();
  }

  @Put('defaults')
  @RequirePermission('acc.cost_center.manage', { scope: 'any' })
  setDefault(
    @Body() dto: SetCostCenterDefaultDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CostCenterDefault[]> {
    return this.service.setDefault(dto, user);
  }

  @Post('defaults/apply')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.cost_center.manage', { scope: 'any' })
  applyDefaults(
    @Body() dto: ApplyDefaultsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ tagged_lines: number }> {
    return this.tags.applyDefaultsRange(dto, user);
  }

  @Delete('defaults/:id')
  @RequirePermission('acc.cost_center.manage', { scope: 'any' })
  removeDefault(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ removed: boolean }> {
    return this.service.removeDefault(id, user);
  }

  /* ----- line tags ----- */

  @Put('tags')
  @RequirePermission('acc.cost_center.tag', { scope: 'any' })
  setTags(
    @Body() dto: TagEntryLinesDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<EntryTags> {
    return this.tags.setTags(dto, user);
  }

  @Get('tags/:entryId')
  @RequirePermission('acc.cost_center.view', { scope: 'any' })
  getTags(
    @Param('entryId', ParseUUIDPipe) entryId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<EntryTags> {
    return this.tags.getTags(entryId, user);
  }

  /* ----- one centre ----- */

  @Get(':id')
  @RequirePermission('acc.cost_center.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<CostCenter> {
    return this.service.get(id);
  }

  @Patch(':id')
  @RequirePermission('acc.cost_center.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCostCenterDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CostCenter> {
    return this.service.update(id, dto, user);
  }

  @Get(':id/lines')
  @RequirePermission('acc.cost_center.report', { scope: 'any' })
  lines(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: CostCenterLinesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PageResult<CostCenterLineRow>> {
    return this.reports.lines(id, query, user);
  }
}
