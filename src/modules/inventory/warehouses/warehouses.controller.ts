import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CreateWarehouseDto } from './dto/create-warehouse.dto';
import { FreezeWarehouseDto } from './dto/freeze-warehouse.dto';
import { UpdateWarehouseDto } from './dto/update-warehouse.dto';

import { WarehousesService } from './warehouses.service';

import type { Warehouse } from './warehouses.types';

@Controller('inventory/warehouses')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class WarehousesController {
  constructor(private readonly warehousesService: WarehousesService) {}

  /*
   * Dynamic authorization:
   *
   * Parent warehouse -> tenant permission required.
   * Child warehouse  -> permission may come from tenant
   *                     or matching branch.
   */
  @Post()
  createWarehouse(
    @Body()
    createWarehouseDto: CreateWarehouseDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ): Promise<Warehouse> {
    return this.warehousesService.createWarehouse(
      createWarehouseDto,
      currentUser,
    );
  }

  /*
   * This endpoint returns ALL restaurant warehouses,
   * therefore tenant scope is required.
   */
  @Get()
  @RequirePermission('inv.warehouse.view', {
    scope: 'tenant',
  })
  getAllWarehouses(): Promise<Warehouse[]> {
    return this.warehousesService.getAllWarehouses();
  }

  /*
   * Warehouse scope cannot be known from :id alone.
   * :id is warehouse_id, NOT branch_id.
   *
   * Service loads the warehouse first, then checks
   * its actual branch_id.
   */
  @Get(':id')
  getWarehouseById(
    @Param('id', ParseUUIDPipe)
    id: string,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ): Promise<Warehouse> {
    return this.warehousesService.getWarehouseById(id, currentUser);
  }

  @Patch(':id')
  updateWarehouse(
    @Param('id', ParseUUIDPipe)
    id: string,

    @Body()
    updateWarehouseDto: UpdateWarehouseDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ): Promise<Warehouse> {
    return this.warehousesService.updateWarehouse(
      id,
      updateWarehouseDto,
      currentUser,
    );
  }

  @Post(':id/freeze')
  @HttpCode(HttpStatus.OK)
  freezeWarehouse(
    @Param('id', ParseUUIDPipe)
    id: string,

    @Body()
    freezeWarehouseDto: FreezeWarehouseDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ): Promise<Warehouse> {
    return this.warehousesService.freezeWarehouse(
      id,
      freezeWarehouseDto.reason,
      currentUser,
    );
  }

  @Post(':id/unfreeze')
  @HttpCode(HttpStatus.OK)
  unfreezeWarehouse(
    @Param('id', ParseUUIDPipe)
    id: string,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ): Promise<Warehouse> {
    return this.warehousesService.unfreezeWarehouse(id, currentUser);
  }
}
