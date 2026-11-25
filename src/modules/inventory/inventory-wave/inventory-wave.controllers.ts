import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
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

import {
  AvailableToPromiseQueryDto,
  CreateAccessGrantDto,
  CreateReservationDto,
  ListReservationsQueryDto,
  ReplaceAllowedItemsDto,
  ReservationQtyDto,
  UpdateWarehouseRulesDto,
} from './dto/inventory-wave.dto';
import type {
  AllowedItem,
  AvailableToPromise,
  StockReservation,
  WarehouseAccessGrant,
  WarehouseOccupancy,
  WarehouseRules,
} from './inventory-wave.types';
import { ReservationsService } from './reservations.service';
import { WarehouseRulesService } from './warehouse-rules.service';

/*
 * FR-WHS-003 / 004 / 005 / 006 + BR-WHS-12. The permission depends on the
 * branch of the warehouse, so the service checks it (like the other
 * /inventory/warehouses/:id routes); the guards only authenticate.
 */
@Controller('inventory/warehouses')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class WarehouseRulesController {
  constructor(private readonly rules: WarehouseRulesService) {}

  @Get(':id/rules')
  getRules(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<WarehouseRules> {
    return this.rules.getRules(id, user);
  }

  @Patch(':id/rules')
  updateRules(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateWarehouseRulesDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<WarehouseRules> {
    return this.rules.updateRules(id, dto, user);
  }

  @Get(':id/allowed-items')
  listAllowed(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<AllowedItem[]> {
    return this.rules.listAllowedItems(id, user);
  }

  @Put(':id/allowed-items')
  replaceAllowed(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplaceAllowedItemsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<AllowedItem[]> {
    return this.rules.replaceAllowedItems(id, dto, user);
  }

  @Delete(':id/allowed-items/:itemId')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeAllowed(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<void> {
    return this.rules.removeAllowedItem(id, itemId, user);
  }

  @Get(':id/occupancy')
  occupancy(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<WarehouseOccupancy> {
    return this.rules.occupancy(id, user);
  }

  @Get(':id/access-grants')
  listGrants(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<WarehouseAccessGrant[]> {
    return this.rules.listGrants(id, user);
  }

  @Post(':id/access-grants')
  @HttpCode(HttpStatus.CREATED)
  createGrant(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateAccessGrantDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<WarehouseAccessGrant[]> {
    return this.rules.createGrant(id, dto, user);
  }

  @Delete(':id/access-grants/:grantId')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeGrant(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('grantId', ParseUUIDPipe) grantId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<void> {
    return this.rules.removeGrant(id, grantId, user);
  }
}

/*
 * FR-INV-010 — reservations and available-to-promise.
 */
@Controller('inventory')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReservationsController {
  constructor(private readonly reservations: ReservationsService) {}

  @Post('reservations')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('inv.reservation.create', { scope: 'any' })
  reserve(
    @Body() dto: CreateReservationDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<StockReservation> {
    return this.reservations.reserve(dto, user.claims.sub, scope);
  }

  @Get('reservations')
  @RequirePermission('inv.reservation.view', { scope: 'any' })
  list(
    @Query() query: ListReservationsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<StockReservation[]> {
    return this.reservations.list(query, scope);
  }

  @Get('reservations/:id')
  @RequirePermission('inv.reservation.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string): Promise<StockReservation> {
    return this.reservations.get(id);
  }

  @Post('reservations/:id/release')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('inv.reservation.manage', { scope: 'any' })
  release(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReservationQtyDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<StockReservation> {
    return this.reservations.release(id, dto.qty, scope);
  }

  @Post('reservations/:id/consume')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('inv.reservation.manage', { scope: 'any' })
  consume(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReservationQtyDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<StockReservation> {
    return this.reservations.consume(id, dto.qty, scope);
  }

  @Get('available-to-promise')
  @RequirePermission('inv.reservation.view', { scope: 'any' })
  availableToPromise(
    @Query() query: AvailableToPromiseQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AvailableToPromise[]> {
    return this.reservations.availableToPromise(query, scope);
  }
}
