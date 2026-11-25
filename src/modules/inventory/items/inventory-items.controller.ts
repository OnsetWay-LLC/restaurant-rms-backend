import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';

import { CreateInventoryItemDto } from './dto/create-inventory-item.dto';
import { ListInventoryItemsQueryDto } from './dto/list-inventory-items-query.dto';
import { UpdateCostingMethodDto } from './dto/update-costing-method.dto';
import { UpdateInventoryItemDto } from './dto/update-inventory-item.dto';

import { InventoryItemsService } from './inventory-items.service';
import type { DeleteOutcome } from '../../../common/database/hard-delete';

import type {
  InventoryItem,
  InventoryItemListResult,
} from './inventory-items.types';

@Controller('inventory/items')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class InventoryItemsController {
  constructor(private readonly inventoryItemsService: InventoryItemsService) {}

  @Get()
  @RequirePermission('inv.item.view', {
    scope: 'any',
  })
  getItems(
    @Query() query: ListInventoryItemsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryItemListResult> {
    return this.inventoryItemsService.getItems(query, scope);
  }

  @Get(':id')
  @RequirePermission('inv.item.view', {
    scope: 'any',
  })
  getItemById(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryItem> {
    return this.inventoryItemsService.getVisibleItem(id, scope);
  }

  @Post()
  @RequirePermission('inv.item.configure', {
    scope: 'tenant',
  })
  createItem(
    @Body() dto: CreateInventoryItemDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<InventoryItem> {
    return this.inventoryItemsService.createItem(dto, user);
  }

  @Patch(':id')
  @RequirePermission('inv.item.configure', {
    scope: 'tenant',
  })
  updateItem(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateInventoryItemDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<InventoryItem> {
    return this.inventoryItemsService.updateItem(id, dto, user);
  }

  @Patch(':id/costing-method')
  @RequirePermission('inv.item.configure', {
    scope: 'tenant',
  })
  updateCostingMethod(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateCostingMethodDto,
  ): Promise<InventoryItem> {
    return this.inventoryItemsService.updateCostingMethod(id, dto);
  }

  /*
   * Pending_Changes A — { deleted: true } or { archived: true }.
   */
  @Delete(':id')
  @RequirePermission('inv.item.configure', {
    scope: 'tenant',
  })
  deleteItem(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<DeleteOutcome> {
    return this.inventoryItemsService.deleteItem(id);
  }
}
