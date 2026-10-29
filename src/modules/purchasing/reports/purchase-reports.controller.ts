import { Controller, Get, Query, UseGuards } from '@nestjs/common';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { PurchaseReportQueryDto } from './dto/purchase-reports-query.dto';
import { PurchaseReportsService } from './purchase-reports.service';

/*
 * PUR — read-only purchasing reports, limited to the user's branches.
 */
@Controller('purchasing/reports')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PurchaseReportsController {
  constructor(private readonly reports: PurchaseReportsService) {}

  @Get('open-orders')
  @RequirePermission('pur.report.view', { scope: 'any' })
  openOrders(
    @Query() query: PurchaseReportQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<unknown> {
    return this.reports.openOrders(query, scope);
  }

  @Get('ap-aging')
  @RequirePermission('pur.report.view', { scope: 'any' })
  apAging(
    @Query() query: PurchaseReportQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<unknown> {
    return this.reports.apAging(query, scope);
  }

  @Get('purchases-by-supplier')
  @RequirePermission('pur.report.view', { scope: 'any' })
  purchasesBySupplier(
    @Query() query: PurchaseReportQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<unknown> {
    return this.reports.purchasesBySupplier(query, scope);
  }

  @Get('purchases-by-item')
  @RequirePermission('pur.report.view', { scope: 'any' })
  purchasesByItem(
    @Query() query: PurchaseReportQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<unknown> {
    return this.reports.purchasesByItem(query, scope);
  }

  @Get('price-variance')
  @RequirePermission('pur.report.view', { scope: 'any' })
  priceVariance(
    @Query() query: PurchaseReportQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<unknown> {
    return this.reports.priceVariance(query, scope);
  }

  @Get('receipts-not-invoiced')
  @RequirePermission('pur.report.view', { scope: 'any' })
  receiptsNotInvoiced(
    @Query() query: PurchaseReportQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<unknown> {
    return this.reports.receiptsNotInvoiced(query, scope);
  }

  @Get('supplier-performance')
  @RequirePermission('pur.report.view', { scope: 'any' })
  supplierPerformance(
    @Query() query: PurchaseReportQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<unknown> {
    return this.reports.supplierPerformance(query, scope);
  }

  @Get('supplier-reconciliation')
  @RequirePermission('pur.report.view', { scope: 'any' })
  supplierReconciliation(
    @Query() query: PurchaseReportQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<unknown> {
    return this.reports.supplierReconciliation(query, scope);
  }

  @Get('input-tax-ledger')
  @RequirePermission('pur.report.view', { scope: 'any' })
  inputTaxLedger(
    @Query() query: PurchaseReportQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<unknown> {
    return this.reports.inputTaxLedger(query, scope);
  }
}
