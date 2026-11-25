import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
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
  CloseProductionOrderDto,
  CommitProductionOrderDto,
  CreateProductionOrderDto,
  CreateReworkDto,
  DecideReworkDto,
  LinkTransferDto,
  ListProductionOrdersQueryDto,
  PickLineDto,
  ReasonBodyDto,
  SpoilageDto,
  UpdateProductionSettingsDto,
  UpsertReasonDto,
  UpsertToleranceDto,
  YieldTrendQueryDto,
} from './dto/production-orders.dto';
import { RecipeProductionExtrasService } from './recipe-production-extras.service';
import { RecipeProductionOrdersService } from './recipe-production-orders.service';
import { RecipeProductionPinService } from './recipe-production-pin.service';
import type {
  OrderDetail,
  OrderList,
  ProductionSettings,
  ReworkRow,
  ToleranceRow,
  VarianceReason,
  YieldTrendRow,
} from './recipe-production-orders.types';

/*
 * K2_PRD — production orders (additive; POST /recipes/production is
 * unchanged). Registered before RecipeBookController.
 */
@Controller('recipes/production-orders')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RecipeProductionOrdersController {
  constructor(private readonly service: RecipeProductionOrdersService) {}

  @Get()
  @RequirePermission('prd.order.view', { scope: 'any' })
  list(
    @Query() query: ListProductionOrdersQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OrderList> {
    return this.service.list(query, scope);
  }

  @Post()
  @RequirePermission('prd.order.create', { scope: 'any' })
  create(
    @Body() dto: CreateProductionOrderDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OrderDetail> {
    return this.service.create(dto, key, scope, user.claims.sub);
  }

  @Get(':id')
  @RequirePermission('prd.order.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OrderDetail> {
    return this.service.get(id, scope);
  }

  @Post(':id/start')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('prd.order.create', { scope: 'any' })
  start(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OrderDetail> {
    return this.service.start(id, scope, user.claims.sub);
  }

  @Post(':id/pick-lines/:lineId/pick')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('prd.order.create', { scope: 'any' })
  pick(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: PickLineDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OrderDetail> {
    return this.service.pick(
      id,
      lineId,
      dto,
      scope,
      user.claims.sub,
      user.authorization.assignments,
    );
  }

  @Post(':id/commit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('prd.order.create', { scope: 'any' })
  commit(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CommitProductionOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OrderDetail> {
    return this.service.commit(id, dto, scope, user.claims.sub);
  }

  @Post(':id/spoilage')
  @RequirePermission('prd.spoilage.record', { scope: 'any' })
  addSpoilage(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SpoilageDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OrderDetail> {
    return this.service.addSpoilage(id, dto, scope, user.claims.sub);
  }

  @Delete(':id/spoilage/:spoilageId')
  @RequirePermission('prd.spoilage.record', { scope: 'any' })
  removeSpoilage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('spoilageId', ParseUUIDPipe) spoilageId: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OrderDetail> {
    return this.service.removeSpoilage(id, spoilageId, scope);
  }

  @Post(':id/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('prd.order.close', { scope: 'any' })
  close(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CloseProductionOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OrderDetail> {
    return this.service.close(id, dto, scope, user.claims.sub);
  }

  @Post(':id/reopen')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('prd.order.reopen', { scope: 'any' })
  reopen(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReasonBodyDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OrderDetail> {
    return this.service.reopen(id, dto, scope, user.claims.sub);
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('prd.order.create', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReasonBodyDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OrderDetail> {
    return this.service.cancel(id, dto, scope, user.claims.sub);
  }

  @Post(':id/transfers')
  @RequirePermission('prd.order.create', { scope: 'any' })
  linkTransfer(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: LinkTransferDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OrderDetail> {
    return this.service.linkTransfer(id, dto, scope, user.claims.sub);
  }

  @Delete(':id/transfers/:transferId')
  @RequirePermission('prd.order.create', { scope: 'any' })
  unlinkTransfer(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('transferId', ParseUUIDPipe) transferId: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OrderDetail> {
    return this.service.unlinkTransfer(id, transferId, scope);
  }
}

@Controller('recipes/production-reworks')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RecipeProductionReworksController {
  constructor(private readonly service: RecipeProductionExtrasService) {}

  @Get()
  @RequirePermission('prd.order.view', { scope: 'any' })
  list(
    @Query('order_id') orderId: string | undefined,
    @Query('status') status: string | undefined,
  ): Promise<ReworkRow[]> {
    return this.service.listReworks({ order_id: orderId, status });
  }

  @Post()
  @RequirePermission('prd.rework.create', { scope: 'any' })
  create(
    @Body() dto: CreateReworkDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ReworkRow> {
    return this.service.createRework(dto, scope, user.claims.sub);
  }

  @Get(':id')
  @RequirePermission('prd.order.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ReworkRow> {
    return this.service.getRework(id, scope);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('prd.rework.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideReworkDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ReworkRow> {
    return this.service.decideRework(id, true, dto, scope, user.claims.sub);
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('prd.rework.approve', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideReworkDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ReworkRow> {
    return this.service.decideRework(id, false, dto, scope, user.claims.sub);
  }
}

@Controller('recipes/production-config')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RecipeProductionConfigController {
  constructor(
    private readonly service: RecipeProductionExtrasService,
    private readonly pins: RecipeProductionPinService,
  ) {}

  @Get('reasons')
  @RequirePermission('prd.order.view', { scope: 'any' })
  reasons(
    @Query('include_inactive') includeInactive: string | undefined,
  ): Promise<VarianceReason[]> {
    return this.service.listReasons(includeInactive !== 'true');
  }

  @Post('reasons')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('prd.config.manage', { scope: 'any' })
  upsertReason(@Body() dto: UpsertReasonDto): Promise<VarianceReason[]> {
    return this.service.upsertReason(dto);
  }

  @Get('tolerances')
  @RequirePermission('prd.order.view', { scope: 'any' })
  tolerances(): Promise<ToleranceRow[]> {
    return this.service.listTolerances();
  }

  @Post('tolerances')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('prd.config.manage', { scope: 'any' })
  upsertTolerance(
    @Body() dto: UpsertToleranceDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ToleranceRow[]> {
    return this.service.upsertTolerance(dto, user.claims.sub);
  }

  @Delete('tolerances/:id')
  @RequirePermission('prd.config.manage', { scope: 'any' })
  deleteTolerance(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ToleranceRow[]> {
    return this.service.deleteTolerance(id);
  }

  @Get('settings')
  @RequirePermission('prd.order.view', { scope: 'any' })
  settings(): Promise<ProductionSettings[]> {
    return this.service.listSettings();
  }

  @Post('settings')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('prd.config.manage', { scope: 'any' })
  updateSettings(
    @Body() dto: UpdateProductionSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ProductionSettings[]> {
    return this.service.updateSettings(dto, user.claims.sub);
  }

  /*
   * Q2 - clears the wrong-PIN lock of a user (5 wrong PINs lock the
   * picker confirmation for 5 minutes).
   */
  @Post('pin-locks/:userId/reset')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('prd.pick.reset_lock', { scope: 'any' })
  resetPinLock(
    @Param('userId', ParseUUIDPipe) userId: string,
  ): Promise<{ user_id: string; cleared: number }> {
    return this.pins.unlock(userId);
  }
}

@Controller('recipes/production-reports')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RecipeProductionReportsController {
  constructor(private readonly service: RecipeProductionExtrasService) {}

  @Get('yield-trend')
  @RequirePermission('prd.report.view', { scope: 'any' })
  yieldTrend(
    @Query() query: YieldTrendQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<YieldTrendRow[]> {
    return this.service.yieldTrend(query, scope);
  }
}
