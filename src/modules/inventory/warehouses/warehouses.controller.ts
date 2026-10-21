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
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import type { DeleteOutcome } from '../../../common/database/hard-delete';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CreateWarehouseDto } from './dto/create-warehouse.dto';
import { FreezeWarehouseDto } from './dto/freeze-warehouse.dto';
import { ListWarehousesQueryDto } from './dto/list-warehouses-query.dto';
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
   * Pending_Changes E2 — scoped list (tenant: all; branch user: the
   * warehouses of their branches). Archived warehouses are hidden.
   */
  @Get()
  @RequirePermission('inv.warehouse.view', {
    scope: 'any',
  })
  getAllWarehouses(
    @Query() query: ListWarehousesQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<Warehouse[]> {
    return this.warehousesService.getAllWarehouses(scope, query);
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

  /*
   * Pending_Changes A — { deleted: true } or { archived: true }.
   */
  @Delete(':id')
  deleteWarehouse(
    @Param('id', ParseUUIDPipe)
    id: string,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ): Promise<DeleteOutcome> {
    return this.warehousesService.deleteWarehouse(id, currentUser);
  }

  /*
   * Brings back an archived warehouse (?status=archived on the list).
   */
  @Post(':id/restore')
  @HttpCode(HttpStatus.OK)
  restoreWarehouse(
    @Param('id', ParseUUIDPipe)
    id: string,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ): Promise<Warehouse> {
    return this.warehousesService.restoreWarehouse(id, currentUser);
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
