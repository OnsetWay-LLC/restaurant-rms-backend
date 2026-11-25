import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { ComplianceScheduleService } from './compliance/compliance-schedule.service';
import type {
  ComplianceDueRecipe,
  ComplianceScheduleRow,
} from './compliance/compliance-schedule.service';
import {
  ComplianceDueQueryDto,
  CreateDishMealDto,
  RejectDishMealDto,
  SetComplianceScheduleDto,
} from './dto/quality-n8.dto';
import { DishMealsService } from './meals/dish-meals.service';
import type { DishMealResult } from './meals/dish-meals.service';

/* listed BEFORE MealsController: staff-meals/dish must not be read as staff-meals/:id */
@Controller('quality')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DishMealsController {
  constructor(private readonly dishes: DishMealsService) {}

  @Post('staff-meals/dish')
  @RequirePermission('qlt.staff_meal.create', { scope: 'any' })
  create(
    @Body() dto: CreateDishMealDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<DishMealResult> {
    return this.dishes.create(dto, user, scope);
  }

  @Get('staff-meals/dish/:groupId')
  @RequirePermission('qlt.staff_meal.view', { scope: 'any' })
  get(
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<DishMealResult> {
    return this.dishes.getGroup(groupId, scope);
  }

  @Post('staff-meals/dish/:groupId/actions/approve')
  @RequirePermission('qlt.staff_meal.approve', { scope: 'any' })
  approve(
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<DishMealResult> {
    return this.dishes.approve(groupId, user, scope);
  }

  @Post('staff-meals/dish/:groupId/actions/reject')
  @RequirePermission('qlt.staff_meal.approve', { scope: 'any' })
  reject(
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @Body() dto: RejectDishMealDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<DishMealResult> {
    return this.dishes.reject(groupId, dto.reason, user.claims.sub, scope);
  }

  @Post('staff-meals/dish/:groupId/actions/void')
  @RequirePermission('qlt.staff_meal.void', { scope: 'any' })
  voidGroup(
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @Body() dto: RejectDishMealDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<DishMealResult> {
    return this.dishes.voidGroup(groupId, dto.reason, user.claims.sub, scope);
  }
}

@Controller('quality')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ComplianceScheduleController {
  constructor(private readonly schedule: ComplianceScheduleService) {}

  @Get('recipe-compliance-schedule')
  @RequirePermission('qlt.recipe_compliance.view', { scope: 'any' })
  list(
    @Query() query: ComplianceDueQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ComplianceScheduleRow[]> {
    return this.schedule.list(scope, query.branch_id);
  }

  @Put('recipe-compliance-schedule')
  @RequirePermission('qlt.recipe_compliance.schedule', { scope: 'any' })
  set(
    @Body() dto: SetComplianceScheduleDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ComplianceScheduleRow[]> {
    return this.schedule.set(dto, user.claims.sub, scope);
  }

  @Get('recipe-compliance-schedule/due')
  @RequirePermission('qlt.recipe_compliance.view', { scope: 'any' })
  due(
    @Query('branch_id', ParseUUIDPipe) branchId: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ComplianceDueRecipe[]> {
    return this.schedule.due(branchId, scope);
  }

  @Post('recipe-compliance-schedule/actions/run')
  @RequirePermission('qlt.recipe_compliance.schedule', { scope: 'any' })
  run(): Promise<{ raised: number }> {
    return this.schedule.runAll();
  }
}
