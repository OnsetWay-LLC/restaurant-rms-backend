import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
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

import { QualityAlertsService } from './alerts/quality-alerts.service';
import { QualitySettingsService } from './common/quality-settings.service';
import { assertBranchAllowed } from './common/quality.util';
import { ComplaintsService } from './complaints/complaints.service';
import { ComplianceService } from './compliance/compliance.service';
import {
  BulkSegregationDto,
  CloseComplaintDto,
  CloseHoldDto,
  ComplianceIndexQueryDto,
  ComputeVarianceDto,
  CostAllocationCompareQueryDto,
  CostAllocationQueryDto,
  CreateComplaintDto,
  CreateComplianceCheckDto,
  CreateControlPointDto,
  CreateHaccpTemplateDto,
  CreateHoldDto,
  CreateMealDto,
  CreateTemperatureDto,
  CreateWasteLogDto,
  CreateWasteReasonDto,
  ListAlertsQueryDto,
  ListComplaintsQueryDto,
  ListComplianceQueryDto,
  ListControlPointsQueryDto,
  ListHoldsQueryDto,
  ListMealsQueryDto,
  ListTemperatureQueryDto,
  ListWasteQueryDto,
  MealReportQueryDto,
  MenuItemHoldQueryDto,
  ReleaseHoldDto,
  RequiredReasonDto,
  SetMealLimitDto,
  SetWastePolicyDto,
  TraceQueryDto,
  UpdateAlertRuleDto,
  UpdateControlPointDto,
  UpdateHaccpTemplateDto,
  UpdateQualitySettingsDto,
  UpdateSegregationRuleDto,
  UpdateWasteReasonDto,
  VarianceQueryDto,
} from './dto/quality.dto';
import { HaccpService } from './haccp/haccp.service';
import { HoldsService } from './holds/holds.service';
import { MealsService } from './meals/meals.service';
import { SodService } from './sod/sod.service';
import { TraceService } from './trace/trace.service';
import { VarianceService } from './variance/variance.service';
import { WasteService } from './waste/waste.service';

@Controller('quality/settings')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class QualitySettingsController {
  constructor(private readonly settings: QualitySettingsService) {}

  @Get()
  @RequirePermission('qlt.settings.view', { scope: 'any' })
  get() {
    return this.settings.get();
  }

  @Put()
  @RequirePermission('qlt.settings.configure', { scope: 'any' })
  update(
    @Body() dto: UpdateQualitySettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.settings.update(dto, user.claims.sub);
  }
}

@Controller('quality')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class WasteController {
  constructor(private readonly waste: WasteService) {}

  @Get('waste-reasons')
  @RequirePermission('qlt.waste_reason.view', { scope: 'any' })
  reasons(@Query('active_only') activeOnly?: string) {
    return this.waste.listReasons(activeOnly === 'true');
  }

  @Post('waste-reasons')
  @RequirePermission('qlt.waste_reason.configure', { scope: 'any' })
  createReason(
    @Body() dto: CreateWasteReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.waste.createReason(dto, user.claims.sub);
  }

  @Put('waste-reasons/:id')
  @RequirePermission('qlt.waste_reason.configure', { scope: 'any' })
  updateReason(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateWasteReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.waste.updateReason(id, dto, user.claims.sub);
  }

  @Get('waste-policy')
  @RequirePermission('qlt.waste_policy.view', { scope: 'any' })
  policies(@CurrentDataScope() scope: DataScope) {
    return this.waste.listPolicies(scope);
  }

  @Put('waste-policy')
  @RequirePermission('qlt.waste_policy.configure', { scope: 'any' })
  setPolicy(
    @Body() dto: SetWastePolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.waste.setPolicy(dto, user.claims.sub, scope);
  }

  @Get('waste-logs')
  @RequirePermission('qlt.waste_log.view', { scope: 'any' })
  list(
    @Query() query: ListWasteQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.waste.listLogs(query, scope);
  }

  @Post('waste-logs')
  @RequirePermission('qlt.waste_log.create', { scope: 'any' })
  create(
    @Body() dto: CreateWasteLogDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.waste.create(dto, user, scope);
  }

  @Get('waste-logs/:id')
  @RequirePermission('qlt.waste_log.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.waste.getLog(id, scope);
  }

  @Post('waste-logs/:id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('qlt.waste_log.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.waste.approve(id, user, scope);
  }

  @Post('waste-logs/:id/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('qlt.waste_log.approve', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RequiredReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.waste.reject(id, dto.reason, user.claims.sub, scope);
  }

  @Post('waste-logs/:id/actions/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('qlt.waste_log.void', { scope: 'any' })
  voidLog(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RequiredReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.waste.voidLog(id, dto.reason, user.claims.sub, scope);
  }

  /* an approved record is never deleted - only voided */
  @Delete('waste-logs/:id')
  @RequirePermission('qlt.waste_log.void', { scope: 'any' })
  remove(): never {
    throw new ConflictException({
      code: 'WASTE_LOG_CANNOT_BE_DELETED',
      message:
        'Waste records are never deleted. Use actions/void with a reason.',
    });
  }
}

@Controller('quality/haccp')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class HaccpController {
  constructor(private readonly haccp: HaccpService) {}

  @Get('templates')
  @RequirePermission('qlt.haccp_check.view', { scope: 'any' })
  templates(
    @Query('branch_id') branchId: string | undefined,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.haccp.listTemplates(branchId, scope);
  }

  @Post('templates')
  @RequirePermission('qlt.haccp.configure', { scope: 'any' })
  createTemplate(
    @Body() dto: CreateHaccpTemplateDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.haccp.createTemplate(dto, user.claims.sub, scope);
  }

  @Put('templates/:id')
  @RequirePermission('qlt.haccp.configure', { scope: 'any' })
  updateTemplate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateHaccpTemplateDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.haccp.updateTemplate(id, dto, user.claims.sub, scope);
  }

  @Get('control-points')
  @RequirePermission('qlt.haccp_check.view', { scope: 'any' })
  points(
    @Query() query: ListControlPointsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.haccp.listPoints(query, scope);
  }

  @Post('control-points')
  @RequirePermission('qlt.haccp.configure', { scope: 'any' })
  createPoint(
    @Body() dto: CreateControlPointDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.haccp.createPoint(dto, user.claims.sub, scope);
  }

  @Put('control-points/:id')
  @RequirePermission('qlt.haccp.configure', { scope: 'any' })
  updatePoint(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateControlPointDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.haccp.updatePoint(id, dto, user.claims.sub, scope);
  }

  @Post('temperature-logs')
  @RequirePermission('qlt.haccp_check.create', { scope: 'any' })
  record(
    @Body() dto: CreateTemperatureDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.haccp.record(dto, user.claims.sub, scope);
  }

  @Get('temperature-logs')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('qlt.haccp_check.view', { scope: 'any' })
  async logs(
    @Query() query: ListTemperatureQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    const result = await this.haccp.listLogs(query, scope);

    return query.format === 'csv'
      ? {
          format: 'csv',
          total: result.total,
          csv: this.haccp.toCsv(result.items),
        }
      : result;
  }

  @Get('temperature-logs/:id')
  @RequirePermission('qlt.haccp_check.view', { scope: 'any' })
  log(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.haccp.getLog(id, scope);
  }

  /* BR-QLT-11 - readings are immutable; add a correcting reading instead */
  @Put('temperature-logs/:id')
  @RequirePermission('qlt.haccp_check.create', { scope: 'any' })
  replace(): never {
    return this.immutable();
  }

  @Patch('temperature-logs/:id')
  @RequirePermission('qlt.haccp_check.create', { scope: 'any' })
  patch(): never {
    return this.immutable();
  }

  @Delete('temperature-logs/:id')
  @RequirePermission('qlt.haccp_check.create', { scope: 'any' })
  remove(): never {
    return this.immutable();
  }

  private immutable(): never {
    throw new ConflictException({
      code: 'READING_IMMUTABLE',
      message:
        'A saved reading cannot be changed. POST a new reading with corrects_log_id.',
    });
  }
}

@Controller('quality')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TraceController {
  constructor(private readonly trace: TraceService) {}

  @Get('trace/batches/:id/forward')
  @RequirePermission('qlt.traceability.view', { scope: 'any' })
  forward(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: TraceQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.trace.forward(id, query.depth ?? 5, scope);
  }

  @Get('trace/orders/:id/backward')
  @RequirePermission('qlt.traceability.view', { scope: 'any' })
  backward(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: TraceQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.trace.backward(id, query.line_id, query.depth ?? 5, scope);
  }
}

@Controller('quality/batch-holds')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class HoldsController {
  constructor(private readonly holds: HoldsService) {}

  @Get()
  @RequirePermission('qlt.batch_hold.view', { scope: 'any' })
  list(@Query() query: ListHoldsQueryDto) {
    return this.holds.list(query);
  }

  @Post()
  @RequirePermission('qlt.batch_hold.create', { scope: 'any' })
  create(
    @Body() dto: CreateHoldDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.holds.create(dto.batch_id, dto.reason, user.claims.sub);
  }

  @Get('menu-items/:menuItemId/check')
  @RequirePermission('qlt.batch_hold.view', { scope: 'any' })
  check(
    @Param('menuItemId', ParseUUIDPipe) menuItemId: string,
    @Query() query: MenuItemHoldQueryDto,
  ) {
    return this.holds.checkMenuItem(menuItemId, query.branch_id);
  }

  @Get(':id')
  @RequirePermission('qlt.batch_hold.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.holds.get(id);
  }

  @Get(':id/affected-orders')
  @RequirePermission('qlt.batch_hold.view', { scope: 'any' })
  affected(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.holds.affected(id, scope);
  }

  @Post(':id/actions/release')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('qlt.batch_hold.release', { scope: 'any' })
  release(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReleaseHoldDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.holds.release(id, dto.note, user.claims.sub);
  }

  @Post(':id/actions/escalate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('qlt.batch_hold.escalate', { scope: 'any' })
  escalate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.holds.escalate(id, user.claims.sub);
  }

  @Post(':id/actions/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('qlt.batch_hold.close', { scope: 'any' })
  close(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CloseHoldDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.holds.close(id, dto.reason, user.claims.sub);
  }

  @Delete(':id')
  @RequirePermission('qlt.batch_hold.close', { scope: 'any' })
  remove(): never {
    throw new ConflictException({
      code: 'HOLD_CANNOT_BE_DELETED',
      message:
        'Holds and recalls are never deleted. Release, or close with a reason.',
    });
  }
}

@Controller('quality')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class MealsController {
  constructor(private readonly meals: MealsService) {}

  @Get('staff-meals')
  @RequirePermission('qlt.staff_meal.view', { scope: 'any' })
  list(
    @Query() query: ListMealsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.meals.list(query, scope);
  }

  @Post('staff-meals')
  @RequirePermission('qlt.staff_meal.create', { scope: 'any' })
  create(
    @Body() dto: CreateMealDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.meals.create(dto, user, scope);
  }

  @Get('staff-meals/report')
  @RequirePermission('qlt.staff_meal.view', { scope: 'any' })
  report(
    @Query() query: MealReportQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.meals.report(query, scope);
  }

  @Get('staff-meals/:id')
  @RequirePermission('qlt.staff_meal.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.meals.get(id, scope);
  }

  @Post('staff-meals/:id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('qlt.staff_meal.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.meals.approve(id, user, scope);
  }

  @Post('staff-meals/:id/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('qlt.staff_meal.approve', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RequiredReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.meals.reject(id, dto.reason, user.claims.sub, scope);
  }

  @Post('staff-meals/:id/actions/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('qlt.staff_meal.void', { scope: 'any' })
  voidMeal(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RequiredReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.meals.voidMeal(id, dto.reason, user.claims.sub, scope);
  }

  @Get('staff-meal-limits')
  @RequirePermission('qlt.staff_meal.view', { scope: 'any' })
  limits() {
    return this.meals.listLimits();
  }

  @Put('staff-meal-limits')
  @RequirePermission('qlt.staff_meal_limit.configure', { scope: 'any' })
  setLimit(
    @Body() dto: SetMealLimitDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.meals.setLimit(dto, user.claims.sub);
  }
}

@Controller('quality/complaints')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ComplaintsController {
  constructor(private readonly complaints: ComplaintsService) {}

  @Get()
  @RequirePermission('qlt.complaint.view', { scope: 'any' })
  list(
    @Query() query: ListComplaintsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.complaints.list(query, scope);
  }

  @Post()
  @RequirePermission('qlt.complaint.create', { scope: 'any' })
  create(
    @Body() dto: CreateComplaintDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.complaints.create(dto, user.claims.sub, scope);
  }

  @Get(':id')
  @RequirePermission('qlt.complaint.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.complaints.get(id, scope);
  }

  @Get(':id/trace')
  @RequirePermission('qlt.traceability.view', { scope: 'any' })
  trace(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.complaints.traceOf(id, scope);
  }

  @Post(':id/actions/investigate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('qlt.complaint.resolve', { scope: 'any' })
  investigate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.complaints.investigate(id, user.claims.sub, scope);
  }

  @Post(':id/actions/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('qlt.complaint.resolve', { scope: 'any' })
  close(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CloseComplaintDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.complaints.close(id, dto, user, scope);
  }
}

@Controller('quality')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ComplianceController {
  constructor(private readonly compliance: ComplianceService) {}

  @Post('recipe-compliance-checks')
  @RequirePermission('qlt.recipe_compliance.create', { scope: 'any' })
  create(
    @Body() dto: CreateComplianceCheckDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.compliance.create(dto, user.claims.sub, scope);
  }

  @Get('recipe-compliance-checks')
  @RequirePermission('qlt.recipe_compliance.view', { scope: 'any' })
  list(
    @Query() query: ListComplianceQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.compliance.list(query, scope);
  }

  @Get('recipe-compliance-checks/:id')
  @RequirePermission('qlt.recipe_compliance.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.compliance.get(id, scope);
  }

  @Get('recipe-compliance-index')
  @RequirePermission('qlt.recipe_compliance.view', { scope: 'any' })
  index(
    @Query() query: ComplianceIndexQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.compliance.index(query, scope);
  }
}

@Controller('quality')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class VarianceController {
  constructor(private readonly variance: VarianceService) {}

  @Get('variance')
  @RequirePermission('qlt.variance.view', { scope: 'any' })
  list(@Query() query: VarianceQueryDto, @CurrentDataScope() scope: DataScope) {
    assertBranchAllowed(scope, query.branch_id);

    return this.variance.list(query);
  }

  @Post('variance/actions/compute')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('qlt.variance.compute', { scope: 'any' })
  compute(
    @Body() dto: ComputeVarianceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    assertBranchAllowed(scope, dto.branch_id);

    return this.variance.compute(dto.branch_id, dto.date, user.claims.sub);
  }

  @Get('cost-allocation')
  @RequirePermission('qlt.cost_allocation.view', { scope: 'any' })
  allocation(
    @Query() query: CostAllocationQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.variance.costAllocation(
      query.branch_id,
      query.from,
      query.to,
      scope,
    );
  }

  @Get('cost-allocation/compare')
  @RequirePermission('qlt.cost_allocation.view', { scope: 'any' })
  compare(
    @Query() query: CostAllocationCompareQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.variance.compare(
      query.branch_ids.split(','),
      query.from,
      query.to,
      scope,
    );
  }
}

@Controller('quality/segregation-rules')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SegregationController {
  constructor(private readonly sod: SodService) {}

  @Get()
  @RequirePermission('qlt.segregation_rule.view', { scope: 'any' })
  list() {
    return this.sod.list();
  }

  @Put('bulk')
  @RequirePermission('qlt.segregation_rule.configure', { scope: 'any' })
  bulk(
    @Body() dto: BulkSegregationDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.sod.bulk(dto, user.claims.sub);
  }

  @Put(':id')
  @RequirePermission('qlt.segregation_rule.configure', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSegregationRuleDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.sod.update(id, dto, user.claims.sub);
  }
}

@Controller('quality/alerts')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class AlertsController {
  constructor(private readonly alerts: QualityAlertsService) {}

  @Get()
  @RequirePermission('qlt.alert.view', { scope: 'any' })
  list(
    @Query() query: ListAlertsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.alerts.list(query, scope);
  }

  @Get('rules')
  @RequirePermission('qlt.alert.view', { scope: 'any' })
  rules() {
    return this.alerts.listRules();
  }

  @Put('rules/:id')
  @RequirePermission('qlt.alert.configure', { scope: 'any' })
  updateRule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAlertRuleDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.alerts.updateRule(id, dto, user.claims.sub);
  }

  @Post(':id/actions/acknowledge')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('qlt.alert.acknowledge', { scope: 'any' })
  acknowledge(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.alerts.acknowledge(id, user.claims.sub, scope);
  }
}
