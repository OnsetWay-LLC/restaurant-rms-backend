import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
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

import { BlockBatchDto } from './dto/block-batch.dto';
import { ListBatchesQueryDto } from './dto/list-batches-query.dto';

import { InventoryBatchesService } from './inventory-batches.service';

import type { BatchDetail, BatchListResult } from './inventory-batches.types';

/*
 * FR-INV-003 — batches are created by receive movements
 * (POST /inventory/movements), not by a separate endpoint.
 */
@Controller('inventory/batches')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class InventoryBatchesController {
  constructor(
    private readonly inventoryBatchesService: InventoryBatchesService,
  ) {}

  @Get()
  @RequirePermission('inv.batch.view', { scope: 'any' })
  getBatches(
    @Query() query: ListBatchesQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<BatchListResult> {
    return this.inventoryBatchesService.getBatches(query, scope);
  }

  @Get(':id')
  @RequirePermission('inv.batch.view', { scope: 'any' })
  getBatch(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<BatchDetail> {
    return this.inventoryBatchesService.getBatch(id, scope);
  }

  @Post(':id/block')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('inv.batch.block', { scope: 'any' })
  blockBatch(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: BlockBatchDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<BatchDetail> {
    return this.inventoryBatchesService.blockBatch(
      id,
      dto.reason,
      currentUser.claims.sub,
      scope,
    );
  }

  @Post(':id/unblock')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('inv.batch.block', { scope: 'any' })
  unblockBatch(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<BatchDetail> {
    return this.inventoryBatchesService.unblockBatch(
      id,
      currentUser.claims.sub,
      scope,
    );
  }
}
