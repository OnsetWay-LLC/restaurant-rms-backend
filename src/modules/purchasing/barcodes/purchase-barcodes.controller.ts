import {
  Body,
  Controller,
  Delete,
  Get,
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

import {
  AddItemBarcodeDto,
  AddSupplierItemBarcodeDto,
  PurchaseLookupQueryDto,
} from './purchase-barcode.dto';
import { PurchaseBarcodesService } from './purchase-barcodes.service';
import type {
  PurchaseBarcodeRow,
  PurchaseScanResult,
} from './purchase-barcodes.service';

/*
 * X4 - purchasing barcodes: scan (GET /purchasing/lookup) and the
 * add / list / remove endpoints for inventory purchase units and supplier items.
 */
@Controller('purchasing')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PurchaseBarcodesController {
  constructor(private readonly barcodes: PurchaseBarcodesService) {}

  @Get('lookup')
  @RequirePermission('pur.barcode.scan', { scope: 'any' })
  lookup(
    @Query() query: PurchaseLookupQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PurchaseScanResult> {
    return this.barcodes.lookup(query, scope);
  }

  @Get('items/:itemId/barcodes')
  @RequirePermission('pur.barcode.scan', { scope: 'any' })
  listForItem(
    @Param('itemId', ParseUUIDPipe) itemId: string,
  ): Promise<PurchaseBarcodeRow[]> {
    return this.barcodes.listForItem(itemId);
  }

  @Post('items/:itemId/barcodes')
  @RequirePermission('pur.barcode.manage', { scope: 'tenant' })
  addForItem(
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: AddItemBarcodeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PurchaseBarcodeRow> {
    return this.barcodes.addForItem(itemId, dto, user.claims.sub);
  }

  @Get('suppliers/:supplierId/items/:id/barcodes')
  @RequirePermission('pur.barcode.scan', { scope: 'any' })
  listForSupplierItem(
    @Param('supplierId', ParseUUIDPipe) supplierId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<PurchaseBarcodeRow[]> {
    return this.barcodes.listForSupplierItem(supplierId, id);
  }

  @Post('suppliers/:supplierId/items/:id/barcodes')
  @RequirePermission('pur.barcode.manage', { scope: 'tenant' })
  addForSupplierItem(
    @Param('supplierId', ParseUUIDPipe) supplierId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddSupplierItemBarcodeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<PurchaseBarcodeRow> {
    return this.barcodes.addForSupplierItem(
      supplierId,
      id,
      dto,
      user.claims.sub,
    );
  }

  @Delete('barcodes/:barcodeId')
  @RequirePermission('pur.barcode.manage', { scope: 'tenant' })
  remove(
    @Param('barcodeId', ParseUUIDPipe) barcodeId: string,
  ): Promise<{ deleted: true }> {
    return this.barcodes.remove(barcodeId);
  }
}
