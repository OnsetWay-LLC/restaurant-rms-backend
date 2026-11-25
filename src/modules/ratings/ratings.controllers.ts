import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  AnalyticsQueryDto,
  CreateLinkDto,
  ListRatingsQueryDto,
  ModerateDto,
  PlatformRatingDto,
  ReplyDto,
  StaffRatingDto,
  UpdateRatingSettingsDto,
} from './dto/ratings.dto';
import { RatingAdminService } from './ratings-admin.service';
import { RatingAlertsService } from './ratings-alerts.service';
import { RatingAnalyticsService } from './ratings-analytics.service';
import { RatingChannelsService } from './ratings-channels.service';
import { RatingIngestService } from './ratings-ingest.service';
import { RatingSettingsService } from './ratings-settings.service';

/*
 * Staff API. Static routes first, ":id" last, so ":id" never shadows them.
 * Employee identity is redacted inside the services unless the caller holds
 * rtg.rating.view_staff for the branch.
 */
@Controller('ratings')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RatingsController {
  constructor(
    private readonly admin: RatingAdminService,
    private readonly analytics: RatingAnalyticsService,
    private readonly settings: RatingSettingsService,
    private readonly channels: RatingChannelsService,
    private readonly ingest: RatingIngestService,
    private readonly alerts: RatingAlertsService,
  ) {}

  /* ---------- settings ---------- */

  @Get('settings/:branchId')
  @RequirePermission('rtg.rating.view', { scope: 'any' })
  getSettings(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.settings.getForUser(branchId, scope);
  }

  @Put('settings/:branchId')
  @RequirePermission('rtg.settings.manage', { scope: 'any' })
  updateSettings(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: UpdateRatingSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.settings.update(branchId, dto, user, scope);
  }

  /* ---------- analytics ---------- */

  @Get('analytics/summary')
  @RequirePermission('rtg.report.view', { scope: 'any' })
  summary(
    @Query() query: AnalyticsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.analytics.summary(query, scope);
  }

  @Get('analytics/branches')
  @RequirePermission('rtg.report.view', { scope: 'any' })
  branches(
    @Query() query: AnalyticsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.analytics.branches(query, scope);
  }

  @Get('analytics/waiters')
  @RequirePermission('rtg.report.view', { scope: 'any' })
  waiters(
    @Query() query: AnalyticsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.analytics.waiters(query, user, scope);
  }

  @Get('analytics/items')
  @RequirePermission('rtg.report.view', { scope: 'any' })
  items(
    @Query() query: AnalyticsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.analytics.items(query, scope);
  }

  @Get('analytics/export')
  @RequirePermission('rtg.report.view', { scope: 'any' })
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="ratings.csv"')
  async exportCsv(
    @Query() query: AnalyticsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<string> {
    const result = await this.analytics.exportCsv(query, user, scope);

    return result.csv;
  }

  @Get('items/:itemId/summary')
  @RequirePermission('rtg.rating.view', { scope: 'any' })
  itemSummary(
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Query() query: AnalyticsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.analytics.itemSummary(itemId, query, scope);
  }

  /* ---------- alerts, moderation queue ---------- */

  @Get('alerts')
  @RequirePermission('rtg.rating.view', { scope: 'any' })
  alertList(@Query('branch_id') branchId?: string) {
    return this.alerts
      .list(branchId && branchId.length > 0 ? branchId : null, 100)
      .then((items) => ({ items }));
  }

  @Get('flagged')
  @RequirePermission('rtg.rating.moderate', { scope: 'any' })
  flagged(
    @CurrentDataScope() scope: DataScope,
    @Query('branch_id') branchId?: string,
  ) {
    return this.admin.flaggedQueue(scope, branchId);
  }

  /* ---------- links (receipt) ---------- */

  @Post('links')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rtg.link.create', { scope: 'any' })
  createLink(@Body() dto: CreateLinkDto, @CurrentDataScope() scope: DataScope) {
    return this.channels.linkFor(dto.order_id, scope, dto.renew ?? false);
  }

  @Get('orders/:orderId/link')
  @RequirePermission('rtg.link.create', { scope: 'any' })
  linkOfOrder(
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.channels.linkFor(orderId, scope, false);
  }

  /* ---------- platform ratings ---------- */

  @Post('ingest/platform')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rtg.ingest.manage', { scope: 'any' })
  ingestPlatform(
    @Body() dto: PlatformRatingDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    this.channels.assertBranch(dto.branch_id, scope);

    return this.ingest.ingest(dto);
  }

  /* ---------- ratings ---------- */

  @Post()
  @RequirePermission('rtg.rating.create', { scope: 'any' })
  createByStaff(
    @Body() dto: StaffRatingDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.admin.createByStaff(dto, user, scope);
  }

  @Get()
  @RequirePermission('rtg.rating.view', { scope: 'any' })
  list(
    @Query() query: ListRatingsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.admin.list(query, user, scope);
  }

  @Get(':id')
  @RequirePermission('rtg.rating.view', { scope: 'any' })
  detail(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.admin.detail(id, user, scope);
  }

  @Post(':id/reply')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rtg.rating.respond', { scope: 'any' })
  reply(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplyDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.admin.reply(id, dto, user, scope);
  }

  @Post(':id/moderate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rtg.rating.moderate', { scope: 'any' })
  moderate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ModerateDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.admin.moderate(id, dto, user, scope);
  }
}
