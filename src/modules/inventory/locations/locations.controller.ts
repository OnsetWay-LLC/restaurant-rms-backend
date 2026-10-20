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

import { CreateLocationDto } from './dto/create-location.dto';
import { ListLocationsQueryDto } from './dto/list-locations-query.dto';
import { LocationBalancesQueryDto } from './dto/location-balances-query.dto';
import { SetDefaultLocationDto } from './dto/set-default-location.dto';
import { UpdateLocationDto } from './dto/update-location.dto';

import type { DeleteOutcome } from '../../../common/database/hard-delete';

import { LocationsService } from './locations.service';

import type {
  ItemDefaultLocationView,
  LocationBalanceRow,
  WarehouseLocation,
  WarehouseLocationView,
} from './locations.types';

/*
 * WHS — shelves, default shelf of an item, stock per shelf.
 * Access follows the warehouse's branch (data scope).
 */
@Controller('inventory')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class LocationsController {
  constructor(private readonly locationsService: LocationsService) {}

  @Get('warehouses/:warehouseId/locations')
  @RequirePermission('inv.warehouse.view', { scope: 'any' })
  listLocations(
    @Param('warehouseId', ParseUUIDPipe) warehouseId: string,
    @Query() query: ListLocationsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<WarehouseLocationView[]> {
    return this.locationsService.listLocations(
      warehouseId,
      query.include_inactive ?? false,
      scope,
    );
  }

  @Post('warehouses/:warehouseId/locations')
  @RequirePermission('inv.warehouse.update', { scope: 'any' })
  createLocation(
    @Param('warehouseId', ParseUUIDPipe) warehouseId: string,
    @Body() dto: CreateLocationDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<WarehouseLocation> {
    return this.locationsService.createLocation(
      warehouseId,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  @Patch('locations/:id')
  @RequirePermission('inv.warehouse.update', { scope: 'any' })
  updateLocation(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateLocationDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<WarehouseLocation> {
    return this.locationsService.updateLocation(
      id,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  /*
   * Pending_Changes A — { deleted: true } or { archived: true }.
   */
  @Delete('locations/:id')
  @RequirePermission('inv.warehouse.update', { scope: 'any' })
  deleteLocation(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<DeleteOutcome> {
    return this.locationsService.deleteLocation(
      id,
      currentUser.claims.sub,
      scope,
    );
  }

  @Get('items/:itemId/default-locations')
  @RequirePermission('inv.warehouse.view', { scope: 'any' })
  getItemDefaults(
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ItemDefaultLocationView[]> {
    return this.locationsService.getItemDefaults(itemId, scope);
  }

  @Put('items/:itemId/default-locations')
  @RequirePermission('inv.item.configure', { scope: 'any' })
  setItemDefault(
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: SetDefaultLocationDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ItemDefaultLocationView[]> {
    return this.locationsService.setItemDefault(
      itemId,
      dto,
      currentUser.claims.sub,
      scope,
    );
  }

  @Delete('items/:itemId/default-locations/:warehouseId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('inv.item.configure', { scope: 'any' })
  deleteItemDefault(
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Param('warehouseId', ParseUUIDPipe) warehouseId: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<void> {
    return this.locationsService.deleteItemDefault(itemId, warehouseId, scope);
  }

  @Get('location-balances')
  @RequirePermission('inv.balance.view', { scope: 'any' })
  getLocationBalances(
    @Query() query: LocationBalancesQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<LocationBalanceRow[]> {
    return this.locationsService.getLocationBalances(query, scope);
  }
}
