import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { ListReorderAlertsQueryDto } from './dto/list-reorder-alerts-query.dto';
import { UpdateReorderPolicyDto } from './dto/update-reorder-policy.dto';

import { ReorderService } from './reorder.service';

import type {
  ReorderAlertListResult,
  ReorderPolicyView,
} from './reorder.types';

/*
 * FR-INV-009 — reorder policy (item level, parent) and alerts
 * (per branch, data scope).
 */
@Controller('inventory')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReorderController {
  constructor(private readonly reorderService: ReorderService) {}

  @Get('items/:id/reorder-policy')
  @RequirePermission('inv.reorder_alert.view', { scope: 'any' })
  getPolicy(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ReorderPolicyView> {
    return this.reorderService.getPolicy(id, scope);
  }

  @Put('items/:id/reorder-policy')
  @RequirePermission('inv.reorder_policy.configure', { scope: 'tenant' })
  setPolicy(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateReorderPolicyDto,
  ): Promise<ReorderPolicyView> {
    /*
     * The policy belongs to the item (parent level): tenant scope, so
     * every branch is visible in the response.
     */
    return this.reorderService.setPolicy(id, dto, {
      all_branches: true,
      branch_ids: [],
      excluded_branch_ids: [],
    });
  }

  @Get('reorder-alerts')
  @RequirePermission('inv.reorder_alert.view', { scope: 'any' })
  listAlerts(
    @Query() query: ListReorderAlertsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ReorderAlertListResult> {
    return this.reorderService.listAlerts(query, scope);
  }
}
