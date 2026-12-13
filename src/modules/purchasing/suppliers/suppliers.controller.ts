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

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CreateSupplierDto } from './dto/create-supplier.dto';
import { ListSuppliersQueryDto } from './dto/list-suppliers-query.dto';
import { UpdateSupplierDto } from './dto/update-supplier.dto';

import { SuppliersService } from './suppliers.service';
import type { DeleteOutcome } from '../../../common/database/hard-delete';

import type { PaginatedSuppliers, SupplierView } from './suppliers.types';

/*
 * FR-PUR-001 (minimal). Viewing is allowed from any scope (a branch
 * storekeeper picks the supplier on a receipt); changes are parent only.
 */
@Controller('purchasing/suppliers')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SuppliersController {
  constructor(private readonly suppliersService: SuppliersService) {}

  @Get()
  @RequirePermission('pur.supplier.view', { scope: 'any' })
  listSuppliers(
    @Query() query: ListSuppliersQueryDto,
  ): Promise<PaginatedSuppliers> {
    return this.suppliersService.listSuppliers(query);
  }

  @Get(':id')
  @RequirePermission('pur.supplier.view', { scope: 'any' })
  getSupplier(@Param('id', ParseUUIDPipe) id: string): Promise<SupplierView> {
    return this.suppliersService.getSupplier(id);
  }

  @Post()
  @RequirePermission('pur.supplier.create', { scope: 'tenant' })
  createSupplier(
    @Body() dto: CreateSupplierDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<SupplierView> {
    return this.suppliersService.createSupplier(dto, currentUser.claims.sub);
  }

  @Patch(':id')
  @RequirePermission('pur.supplier.update', { scope: 'tenant' })
  updateSupplier(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSupplierDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<SupplierView> {
    return this.suppliersService.updateSupplier(
      id,
      dto,
      currentUser.claims.sub,
    );
  }

  @Post(':id/restore')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pur.supplier.update', { scope: 'tenant' })
  restoreSupplier(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<SupplierView> {
    return this.suppliersService.restoreSupplier(id, currentUser.claims.sub);
  }

  /*
   * Pending_Changes A — { deleted: true } or { archived: true }.
   */
  @Delete(':id')
  @RequirePermission('pur.supplier.update', { scope: 'tenant' })
  deleteSupplier(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<DeleteOutcome> {
    return this.suppliersService.deleteSupplier(id, currentUser.claims.sub);
  }
}
