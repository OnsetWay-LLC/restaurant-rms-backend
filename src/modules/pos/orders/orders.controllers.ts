import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  ParseUUIDPipe,
  Patch,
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
import { PosIdempotencyService } from '../common/pos-idempotency.service';

import {
  BranchQueryDto,
  CreateStationDto,
  SendToKitchenDto,
  SetBranchSettingsDto,
  SetRouteDto,
  TicketsQueryDto,
  UpdateStationDto,
  VoidLineDto,
} from './dto/kitchen.dto';
import {
  ApplyCompDto,
  ApplyDiscountDto,
  DiscountPolicyQueryDto,
  SetDiscountPolicyDto,
} from './dto/discount.dto';
import { ApplyRewardDto } from './dto/reward.dto';
import {
  AddLineDto,
  CreateOrderDto,
  ListOrdersQueryDto,
  ParkOrderDto,
  RemoveLineDto,
  UpdateLineDto,
  UpdateOrderDto,
} from './dto/order.dto';
import {
  CreateSectionDto,
  CreateTableDto,
  ListFloorQueryDto,
  SetTableStatusDto,
  UpdateSectionDto,
  UpdateTableDto,
} from './dto/table.dto';
import { DiscountPolicyService } from './discount-policy.service';
import { DiscountsService } from './discounts.service';
import { KitchenService } from './kitchen.service';
import { OrderKitchenService } from './order-kitchen.service';
import { OrdersService } from './orders.service';
import { PosRewardsService } from './pos-rewards.service';
import { TablesService } from './tables.service';

/* POS-1a — floor plan: sections and tables. */
@Controller('pos/tables')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TablesController {
  constructor(private readonly tables: TablesService) {}

  @Get('floor')
  @RequirePermission('pos.table.view', { scope: 'any' })
  floor(
    @Query() query: ListFloorQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tables.floor(query, scope);
  }

  @Post('sections')
  @RequirePermission('pos.table.manage', { scope: 'any' })
  createSection(
    @Body() dto: CreateSectionDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tables.createSection(dto, scope);
  }

  @Patch('sections/:id')
  @RequirePermission('pos.table.manage', { scope: 'any' })
  updateSection(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSectionDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tables.updateSection(id, dto, scope);
  }

  @Post()
  @RequirePermission('pos.table.manage', { scope: 'any' })
  createTable(
    @Body() dto: CreateTableDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tables.createTable(dto, scope);
  }

  @Patch(':id')
  @RequirePermission('pos.table.manage', { scope: 'any' })
  updateTable(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateTableDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tables.updateTable(id, dto, scope);
  }

  @Put(':id/status')
  @RequirePermission('pos.table.view', { scope: 'any' })
  setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetTableStatusDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tables.setStatus(id, dto, scope);
  }
}

/* POS-1a — orders: create, lines, lock, park/cancel, cart trail. */
@Controller('pos/orders')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly discounts: DiscountsService,
    private readonly orderKitchen: OrderKitchenService,
    private readonly idempotency: PosIdempotencyService,
    private readonly rewards: PosRewardsService,
  ) {}

  @Post()
  @RequirePermission('pos.order.create', { scope: 'any' })
  create(
    @Body() dto: CreateOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotency.run(
      key,
      'pos.order.create',
      user.claims.sub,
      dto,
      () => this.orders.create(dto, user, scope),
    );
  }

  @Get()
  @RequirePermission('pos.order.view', { scope: 'any' })
  list(
    @Query() query: ListOrdersQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.list(query, user, scope);
  }

  @Get(':id')
  @RequirePermission('pos.order.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.get(id, user, scope);
  }

  @Get(':id/trail')
  @RequirePermission('pos.order.view', { scope: 'any' })
  trail(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.trail(id, user, scope);
  }

  @Patch(':id')
  @RequirePermission('pos.order.update', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.update(id, dto, user, scope);
  }

  @Post(':id/lines')
  @RequirePermission('pos.order.update', { scope: 'any' })
  addLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddLineDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotency.run(
      key,
      `pos.order.line:${id}`,
      user.claims.sub,
      dto,
      () => this.orders.addLine(id, dto, user, scope),
    );
  }

  @Patch(':id/lines/:lineId')
  @RequirePermission('pos.order.update', { scope: 'any' })
  updateLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: UpdateLineDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.updateLine(id, lineId, dto, user, scope);
  }

  @Delete(':id/lines/:lineId')
  @RequirePermission('pos.order.update', { scope: 'any' })
  async removeLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: RemoveLineDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    const result = await this.orders.removeLine(id, lineId, dto, user, scope);

    await this.rewards.sweep(id, user, scope);

    return result;
  }

  /* B8: a free item paid for with points (does not block move-lines / merge) */
  @Post(':id/lines/:lineId/actions/apply-reward')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.create', { scope: 'any' })
  applyReward(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: ApplyRewardDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.discounts.applyReward(id, lineId, dto, user, scope);
  }

  @Post(':id/actions/confirm')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  confirm(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.confirm(id, user, scope);
  }

  @Post(':id/actions/park')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  park(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ParkOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.park(id, dto, user, scope);
  }

  @Post(':id/actions/resume')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  resume(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.resume(id, user, scope);
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  async cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ParkOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    const result = await this.orders.cancel(id, dto, user, scope);

    await this.rewards.sweep(id, user, scope);

    return result;
  }

  @Post(':id/discounts')
  @RequirePermission('pos.discount.apply', { scope: 'any' })
  applyDiscount(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApplyDiscountDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Ip() ip: string,
  ) {
    return this.discounts.apply(id, dto, user, scope, ip);
  }

  @Post(':id/comps')
  @RequirePermission('pos.comp.apply', { scope: 'any' })
  comp(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApplyCompDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Ip() ip: string,
  ) {
    return this.discounts.comp(id, dto, user, scope, ip);
  }

  @Delete(':id/discounts/:discountId')
  @RequirePermission('pos.order.update', { scope: 'any' })
  removeDiscount(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('discountId', ParseUUIDPipe) discountId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.discounts.remove(id, discountId, user, scope);
  }

  @Post(':id/actions/send')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  send(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendToKitchenDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotency.run(
      key,
      `pos.order.send:${id}`,
      user.claims.sub,
      dto,
      () => this.orderKitchen.send(id, dto, user, scope),
    );
  }

  @Post(':id/lines/:lineId/actions/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.void.apply', { scope: 'any' })
  voidLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: VoidLineDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Ip() ip: string,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotency.run(
      key,
      `pos.order.void:${id}:${lineId}`,
      user.claims.sub,
      dto,
      async () => {
        const result = await this.orderKitchen.voidLine(
          id,
          lineId,
          dto,
          user,
          scope,
          ip,
        );

        await this.rewards.sweep(id, user, scope);

        return result;
      },
    );
  }

  @Post(':id/lock')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  lock(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.acquireLock(id, user, scope);
  }

  @Post(':id/lock/heartbeat')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  heartbeat(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.heartbeat(id, user, scope);
  }

  @Delete(':id/lock')
  @RequirePermission('pos.order.update', { scope: 'any' })
  unlock(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.releaseLock(id, user, scope);
  }
}

/* B2 / B3 — discount caps and comp limits per role. */
@Controller('pos/discount-policy')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DiscountPolicyController {
  constructor(private readonly policy: DiscountPolicyService) {}

  @Get()
  @RequirePermission('pos.discount.policy.manage', { scope: 'any' })
  list(@Query() query: DiscountPolicyQueryDto) {
    return this.policy.list(query.branch_id);
  }

  @Put()
  @RequirePermission('pos.discount.policy.manage', { scope: 'any' })
  set(
    @Body() dto: SetDiscountPolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.policy.set(dto, user.claims.sub);
  }
}

/* POS-1b — kitchen stations, routing and the kitchen screen. */
@Controller('pos/kitchen')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class KitchenController {
  constructor(private readonly kitchen: KitchenService) {}

  @Get('stations')
  @RequirePermission('pos.kitchen.view', { scope: 'any' })
  stations(
    @Query() query: BranchQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kitchen.listStations(query.branch_id, scope);
  }

  @Post('stations')
  @RequirePermission('pos.kitchen.manage', { scope: 'any' })
  createStation(
    @Body() dto: CreateStationDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kitchen.createStation(dto, scope);
  }

  @Patch('stations/:id')
  @RequirePermission('pos.kitchen.manage', { scope: 'any' })
  updateStation(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStationDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kitchen.updateStation(id, dto, scope);
  }

  @Put('routes')
  @RequirePermission('pos.kitchen.manage', { scope: 'any' })
  setRoute(@Body() dto: SetRouteDto, @CurrentDataScope() scope: DataScope) {
    return this.kitchen.setRoute(dto, scope);
  }

  @Delete('routes/:id')
  @RequirePermission('pos.kitchen.manage', { scope: 'any' })
  deleteRoute(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kitchen.deleteRoute(id, scope);
  }

  @Get('tickets')
  @RequirePermission('pos.kitchen.view', { scope: 'any' })
  tickets(
    @Query() query: TicketsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kitchen.tickets(query, scope);
  }

  @Post('lines/:lineId/actions/ready')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.kitchen.update', { scope: 'any' })
  ready(
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kitchen.setLineStatus(lineId, 'ready', user, scope);
  }

  @Post('lines/:lineId/actions/served')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.kitchen.update', { scope: 'any' })
  served(
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kitchen.setLineStatus(lineId, 'served', user, scope);
  }
}

/* The warehouse a branch sells (and deducts stock) from. */
@Controller('pos/branch-settings')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PosBranchSettingsController {
  constructor(private readonly kitchen: KitchenService) {}

  @Get(':branchId')
  @RequirePermission('pos.settings.manage', { scope: 'any' })
  get(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kitchen.getBranchSettings(branchId, scope);
  }

  @Put(':branchId')
  @RequirePermission('pos.settings.manage', { scope: 'any' })
  set(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: SetBranchSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.kitchen.setBranchSettings(
      branchId,
      dto,
      user.claims.sub,
      scope,
    );
  }
}
