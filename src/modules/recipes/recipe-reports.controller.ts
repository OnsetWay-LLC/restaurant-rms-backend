import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { IsIn, IsOptional, IsUUID } from 'class-validator';

import type { DataScope } from '../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { SALES_CHANNELS } from '../menu/menu-config.types';
import type { SalesChannel } from '../menu/menu-config.types';

import { RecipeCostingService } from './recipe-costing.service';
import type { CostReport, FoodCostLevel } from './recipe-costing.types';

class CostReportQueryDto {
  /* omitted = head office (restaurant prices) */
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(SALES_CHANNELS)
  channel?: SalesChannel;

  @IsOptional()
  @IsIn(['ok', 'warning', 'critical'])
  level?: FoodCostLevel;

  @IsOptional()
  @IsIn(['food_cost_pct', 'cost_per_unit', 'name'])
  sort?: 'food_cost_pct' | 'cost_per_unit' | 'name';
}

/*
 * 3.3 — reports across recipes. Registered before RecipeBookController
 * so /recipes/cost-report is not read as /recipes/:id.
 */
@Controller('recipes')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RecipeReportsController {
  constructor(private readonly costingService: RecipeCostingService) {}

  @Get('cost-report')
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  costReport(
    @Query() query: CostReportQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<CostReport> {
    assertBranchInScope(scope, query.branch_id ?? null);

    return this.costingService.costReport({
      branch_id: query.branch_id,
      channel: query.channel ?? 'dine_in',
      level: query.level,
      sort: query.sort ?? 'food_cost_pct',
    });
  }
}
