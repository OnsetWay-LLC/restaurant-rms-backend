import {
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
import { IsOptional, IsUUID } from 'class-validator';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { RecipeCostingService } from './recipe-costing.service';
import type {
  CostComparison,
  CostSnapshot,
  RecipeCost,
} from './recipe-costing.types';

class CostQueryDto {
  @IsOptional()
  @IsUUID()
  version_id?: string;
}

/*
 * RCP B-2 — recipe cost, cost tree, food cost %, comparison, snapshots.
 */
@Controller('recipes')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RecipeCostingController {
  constructor(private readonly costingService: RecipeCostingService) {}

  @Get(':id/cost')
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  cost(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: CostQueryDto,
  ): Promise<RecipeCost> {
    return this.costingService.recipeCost(id, query.version_id);
  }

  @Get(':id/cost-comparison')
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  comparison(@Param('id', ParseUUIDPipe) id: string): Promise<CostComparison> {
    return this.costingService.comparison(id);
  }

  @Get(':id/cost-snapshots')
  @RequirePermission('rcp.recipe.view', { scope: 'any' })
  snapshots(@Param('id', ParseUUIDPipe) id: string): Promise<CostSnapshot[]> {
    return this.costingService.snapshots(id);
  }

  @Post(':id/cost/recalculate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('rcp.recipe.update', { scope: 'any' })
  recalculate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RecipeCost> {
    return this.costingService.recalculate(id, user.claims.sub);
  }
}
