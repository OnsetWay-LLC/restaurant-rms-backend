import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import type { DeleteOutcome } from '../../../common/database/hard-delete';

import { CreateWarehouseSupplyLinkDto } from './dto/create-warehouse-supply-link.dto';
import {
  LinkedSourcesQueryDto,
  LinkedTargetsQueryDto,
  SupplierTargetsQueryDto,
} from './dto/linked-warehouses-query.dto';
import { ListWarehouseSupplyLinksQueryDto } from './dto/list-warehouse-supply-links-query.dto';
import { SupplyLinkModeDto } from './dto/supply-link-mode.dto';
import { UpdateWarehouseSupplyLinkDto } from './dto/update-warehouse-supply-link.dto';
import { WarehouseSupplyLinksService } from './warehouse-supply-links.service';
import type {
  LinkedWarehouseOption,
  WarehouseSupplyLinkView,
} from './warehouse-supply-links.types';

/*
 * Routes without @RequirePermission check permissions in the service
 * (by the branches of both ends); PermissionGuard lets them through.
 */
@Controller('inventory/warehouse-supply-links')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class WarehouseSupplyLinksController {
  constructor(
    private readonly warehouseSupplyLinksService: WarehouseSupplyLinksService,
  ) {}

  @Get('mode')
  @RequirePermission('inv.warehouse_supply_link.view', { scope: 'any' })
  getMode() {
    return this.warehouseSupplyLinksService.getMode();
  }

  @Put('mode')
  @RequirePermission('inv.settings.configure', { scope: 'tenant' })
  setMode(
    @Body() dto: SupplyLinkModeDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ) {
    return this.warehouseSupplyLinksService.setMode(
      dto,
      currentUser.claims.sub,
    );
  }

  /*
   * D9 — dropdowns.
   */
  @Get('targets')
  @RequirePermission('trf.transfer_request.view', { scope: 'any' })
  getTargets(
    @Query() query: LinkedTargetsQueryDto,
  ): Promise<LinkedWarehouseOption[]> {
    return this.warehouseSupplyLinksService.getLinkedTargets(
      query.source_warehouse_id,
    );
  }

  @Get('sources')
  @RequirePermission('trf.transfer_request.view', { scope: 'any' })
  getSources(
    @Query() query: LinkedSourcesQueryDto,
  ): Promise<LinkedWarehouseOption[]> {
    return this.warehouseSupplyLinksService.getLinkedSources(
      query.target_warehouse_id,
    );
  }

  @Get('supplier-targets')
  @RequirePermission('inv.movement.view', { scope: 'any' })
  getSupplierTargets(
    @Query() query: SupplierTargetsQueryDto,
  ): Promise<LinkedWarehouseOption[]> {
    return this.warehouseSupplyLinksService.getSupplierTargets(
      query.supplier_id,
    );
  }

  @Post()
  createSupplyLink(
    @Body() dto: CreateWarehouseSupplyLinkDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<WarehouseSupplyLinkView> {
    return this.warehouseSupplyLinksService.createSupplyLink(dto, currentUser);
  }

  @Get()
  getAllSupplyLinks(
    @Query() query: ListWarehouseSupplyLinksQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<WarehouseSupplyLinkView[]> {
    return this.warehouseSupplyLinksService.getAllSupplyLinks(
      query,
      currentUser,
    );
  }

  @Get(':id')
  getSupplyLinkById(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<WarehouseSupplyLinkView> {
    return this.warehouseSupplyLinksService.getSupplyLinkById(id, currentUser);
  }

  @Patch(':id')
  updateSupplyLink(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateWarehouseSupplyLinkDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<WarehouseSupplyLinkView> {
    return this.warehouseSupplyLinksService.updateSupplyLink(
      id,
      dto,
      currentUser,
    );
  }

  @Delete(':id')
  deleteSupplyLink(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<DeleteOutcome> {
    return this.warehouseSupplyLinksService.deleteSupplyLink(id, currentUser);
  }
}
