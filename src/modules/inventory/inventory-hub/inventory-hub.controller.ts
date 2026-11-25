import { Controller, Get, Query, UseGuards } from '@nestjs/common';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { InventoryHubQueryDto } from './inventory-hub.dto';
import {
  INVENTORY_HUB_SLUGS,
  InventoryHubService,
} from './inventory-hub.service';
import type { InventoryHubReport } from './inventory-hub.service';

/*
 * T1_REPORTS_IO: the inventory report hub. JSON here; every report is also in
 * the report catalog (codes inv.hub_*) so POST /reports/output/report/:code
 * writes it as PDF / Word / Excel / CSV / HTML.
 */
@Controller('inventory/report-hub')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class InventoryHubController {
  constructor(private readonly hub: InventoryHubService) {}

  @Get()
  @RequirePermission('report.print', { scope: 'any' })
  list(): { slugs: readonly string[] } {
    return { slugs: INVENTORY_HUB_SLUGS };
  }

  @Get('stock-balances')
  @RequirePermission('inv.balance.view', { scope: 'any' })
  stockBalances(
    @Query() q: InventoryHubQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryHubReport> {
    return this.hub.run('stock-balances', q, scope);
  }

  @Get('movement-summary')
  @RequirePermission('inv.movement.view', { scope: 'any' })
  movementSummary(
    @Query() q: InventoryHubQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryHubReport> {
    return this.hub.run('movement-summary', q, scope);
  }

  @Get('item-card')
  @RequirePermission('inv.movement.view', { scope: 'any' })
  itemCard(
    @Query() q: InventoryHubQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryHubReport> {
    return this.hub.run('item-card', q, scope);
  }

  @Get('expiry')
  @RequirePermission('inv.batch.view', { scope: 'any' })
  expiry(
    @Query() q: InventoryHubQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryHubReport> {
    return this.hub.run('expiry', q, scope);
  }

  @Get('batches')
  @RequirePermission('inv.batch.view', { scope: 'any' })
  batches(
    @Query() q: InventoryHubQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryHubReport> {
    return this.hub.run('batches', q, scope);
  }

  @Get('dead-stock')
  @RequirePermission('inv.balance.view', { scope: 'any' })
  deadStock(
    @Query() q: InventoryHubQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryHubReport> {
    return this.hub.run('dead-stock', q, scope);
  }

  @Get('shortages')
  @RequirePermission('inv.reorder_alert.view', { scope: 'any' })
  shortages(
    @Query() q: InventoryHubQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryHubReport> {
    return this.hub.run('shortages', q, scope);
  }

  @Get('manual-adjustments')
  @RequirePermission('inv.movement.view', { scope: 'any' })
  manualAdjustments(
    @Query() q: InventoryHubQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryHubReport> {
    return this.hub.run('manual-adjustments', q, scope);
  }

  @Get('count-variances')
  @RequirePermission('inv.count.update', { scope: 'any' })
  countVariances(
    @Query() q: InventoryHubQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<InventoryHubReport> {
    return this.hub.run('count-variances', q, scope);
  }
}
