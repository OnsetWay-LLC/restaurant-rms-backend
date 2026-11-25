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
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  CommissionRuleInstallDto,
  ListQueueQueryDto,
  ListRatingsQueryDto,
  ManualRatingDto,
  MenuSyncQueryDto,
  PreviewNormalizeDto,
  RunMenuSyncDto,
  StockReturnDto,
  TestConnectionDto,
  UpsertAdapterConfigDto,
} from './dto/plat.dto';
import { PlatConfigService } from './plat-config.service';
import { PlatMenuSyncService } from './plat-menu-sync.service';
import { PlatOutboundService } from './plat-outbound.service';
import { PlatRatingsService } from './plat-ratings.service';
import { PlatReturnsService } from './plat-returns.service';
import { ADAPTER_CODES } from './plat.types';
import type { AdapterCode } from './plat.types';

/* ------------------------------ adapter configuration ----------------------------- */

@Controller('delivery/platform/adapters')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PlatAdaptersController {
  constructor(private readonly config: PlatConfigService) {}

  @Get()
  @RequirePermission('delivery.platform.view', { scope: 'any' })
  list() {
    return this.config.list();
  }

  /* editor defaults for one adapter family: generic | talabat | careem | custom_aggregator_1 */
  @Get('defaults/:adapter')
  @RequirePermission('delivery.platform.view', { scope: 'any' })
  defaults(@Param('adapter') adapter: string) {
    const known = (ADAPTER_CODES as readonly string[]).includes(adapter);

    return this.config.defaults((known ? adapter : 'generic') as AdapterCode);
  }

  @Get(':providerId')
  @RequirePermission('delivery.platform.view', { scope: 'any' })
  get(@Param('providerId', ParseUUIDPipe) providerId: string) {
    return this.config.get(providerId);
  }

  @Put(':providerId')
  @RequirePermission('delivery.platform.configure', { scope: 'any' })
  upsert(
    @Param('providerId', ParseUUIDPipe) providerId: string,
    @Body() dto: UpsertAdapterConfigDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.config.upsert(providerId, dto, user.claims.sub);
  }

  @Post(':providerId/actions/enable')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.platform.configure', { scope: 'any' })
  enable(
    @Param('providerId', ParseUUIDPipe) providerId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.config.setEnabled(providerId, true, user.claims.sub);
  }

  @Post(':providerId/actions/disable')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.platform.configure', { scope: 'any' })
  disable(
    @Param('providerId', ParseUUIDPipe) providerId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.config.setEnabled(providerId, false, user.claims.sub);
  }

  @Post(':providerId/actions/test-connection')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.platform.manage', { scope: 'any' })
  test(
    @Param('providerId', ParseUUIDPipe) providerId: string,
    @Body() dto: TestConnectionDto,
  ) {
    return this.config.testConnection(providerId, dto);
  }

  @Post(':providerId/actions/preview-normalize')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.platform.configure', { scope: 'any' })
  preview(
    @Param('providerId', ParseUUIDPipe) providerId: string,
    @Body() dto: PreviewNormalizeDto,
  ) {
    return this.config.previewNormalize(providerId, dto);
  }

  @Post(':providerId/actions/install-statement-template')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.platform.configure', { scope: 'any' })
  statementTemplate(
    @Param('providerId', ParseUUIDPipe) providerId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.config.installStatementTemplate(providerId, user.claims.sub);
  }

  @Post(':providerId/actions/install-commission-rule')
  @RequirePermission('delivery.platform.configure', { scope: 'any' })
  commissionRule(
    @Param('providerId', ParseUUIDPipe) providerId: string,
    @Body() dto: CommissionRuleInstallDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.config.installCommissionRule(providerId, dto, user.claims.sub);
  }
}

/* ------------------------------ outbound queue ----------------------------- */

@Controller('delivery/platform/queue')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PlatQueueController {
  constructor(private readonly queue: PlatOutboundService) {}

  @Get()
  @RequirePermission('delivery.platform.view', { scope: 'any' })
  list(
    @Query() query: ListQueueQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.queue.list(query, scope);
  }

  @Get('stats')
  @RequirePermission('delivery.platform.view', { scope: 'any' })
  stats() {
    return this.queue.stats();
  }

  @Get(':id')
  @RequirePermission('delivery.platform.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.queue.get(id);
  }

  @Post(':id/actions/retry')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.platform.manage', { scope: 'any' })
  retry(@Param('id', ParseUUIDPipe) id: string) {
    return this.queue.retry(id);
  }

  @Post(':id/actions/discard')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.platform.manage', { scope: 'any' })
  discard(@Param('id', ParseUUIDPipe) id: string) {
    return this.queue.discard(id);
  }
}

/* ------------------------------ menu / availability sync ----------------------------- */

@Controller('delivery/platform/menu-sync')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PlatMenuSyncController {
  constructor(private readonly sync: PlatMenuSyncService) {}

  /* what the platform should show now (computed, nothing is sent) */
  @Get('preview')
  @RequirePermission('delivery.platform.view', { scope: 'any' })
  preview(@Query() query: MenuSyncQueryDto) {
    return this.sync.compute(query.provider_id, query.branch_id);
  }

  /* what was last pushed */
  @Get('state')
  @RequirePermission('delivery.platform.view', { scope: 'any' })
  state(@Query() query: MenuSyncQueryDto) {
    return this.sync.state(query.provider_id, query.branch_id);
  }

  @Post('actions/run')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.platform.manage', { scope: 'any' })
  run(
    @Body() dto: RunMenuSyncDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.sync.runFor(dto, user.claims.sub, scope);
  }
}

/* ------------------------------ stock return ----------------------------- */

@Controller('delivery/platform/orders')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PlatOrdersController {
  constructor(private readonly returns: PlatReturnsService) {}

  @Post(':id/actions/return-stock')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.platform.manage', { scope: 'any' })
  returnStock(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StockReturnDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.returns.returnStock(id, dto, user, scope);
  }
}

/* ------------------------------ ratings ----------------------------- */

@Controller('delivery/platform/ratings')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PlatRatingsController {
  constructor(private readonly ratings: PlatRatingsService) {}

  @Get()
  @RequirePermission('delivery.platform.rating.view', { scope: 'any' })
  list(
    @Query() query: ListRatingsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.ratings.list(query, scope);
  }

  @Get('summary')
  @RequirePermission('delivery.platform.rating.view', { scope: 'any' })
  summary(
    @Query() query: ListRatingsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.ratings.summary(query, scope);
  }

  @Post()
  @RequirePermission('delivery.platform.manage', { scope: 'any' })
  create(@Body() dto: ManualRatingDto) {
    return this.ratings.createManual(dto);
  }

  @Post('actions/sync-pending')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.platform.manage', { scope: 'any' })
  syncPending() {
    return this.ratings.syncPending();
  }
}
