import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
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

import { ClarityService } from './clarity.service';
import {
  AttributeWasteDto,
  CancelPlanDto,
  CfoThresholdDto,
  ClarityQueryDto,
  ConvertSuggestionDto,
  CreateActionDto,
  CreateLinkDto,
  CreatePlanDto,
  CreateProposalDto,
  DecisionDto,
  DismissSuggestionDto,
  ExtendMonitoringDto,
  ListActionsQueryDto,
  ListAlertsQueryDto,
  ListCapacityQueryDto,
  ListPlansQueryDto,
  ListProposalsQueryDto,
  PlanDateQueryDto,
  PlanLineInputDto,
  PublishProposalDto,
  RescheduleSlotDto,
  RollbackDto,
  ScheduleDto,
  ScheduleQueryDto,
  SensoryEvaluationDto,
  TrainingSessionDto,
  TrialBatchDto,
  UnattributedQueryDto,
  UpdateActionDto,
  UpdateLinkDto,
  UpdatePlanLineDto,
  UpdatePlanningSettingsDto,
  UpdateProposalDto,
  UpsertCapacityDto,
  UpsertItemParamsDto,
  UpsertRecipeParamsDto,
  VoidTrainingDto,
  WasteListQueryDto,
} from './dto/planning.dto';
import { ExecutionService } from './execution.service';
import { PlanningConfigService } from './planning-config.service';
import { PlansService } from './plans.service';
import { RecipeChangeService } from './recipe-change.service';
import { RequirementsService } from './requirements.service';
import { SchedulingService } from './scheduling.service';

/* ------------------------------ config ------------------------------ */

@Controller('production-plans/config')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PlanningConfigController {
  constructor(private readonly config: PlanningConfigService) {}

  @Get('settings')
  @RequirePermission('ppl.settings.view', { scope: 'any' })
  settings() {
    return this.config.getSettings();
  }

  @Put('settings')
  @RequirePermission('ppl.settings.configure', { scope: 'any' })
  updateSettings(
    @Body() dto: UpdatePlanningSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.config.updateSettings(dto, user.user.id);
  }

  @Get('item-params')
  @RequirePermission('ppl.settings.view', { scope: 'any' })
  itemParams() {
    return this.config.listItemParams();
  }

  @Put('item-params/:itemId')
  @RequirePermission('ppl.config.manage', { scope: 'any' })
  putItemParams(
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: UpsertItemParamsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.config.upsertItemParams(itemId, dto, user.user.id);
  }

  @Get('recipe-params')
  @RequirePermission('ppl.settings.view', { scope: 'any' })
  recipeParams() {
    return this.config.listRecipeParams();
  }

  @Put('recipe-params/:recipeId')
  @RequirePermission('ppl.config.manage', { scope: 'any' })
  putRecipeParams(
    @Param('recipeId', ParseUUIDPipe) recipeId: string,
    @Body() dto: UpsertRecipeParamsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.config.upsertRecipeParams(recipeId, dto, user.user.id);
  }

  @Get('station-capacity')
  @RequirePermission('ppl.settings.view', { scope: 'any' })
  capacity(@Query() query: ListCapacityQueryDto) {
    return this.config.listCapacity(query.branch_id);
  }

  @Put('station-capacity')
  @RequirePermission('ppl.config.manage', { scope: 'any' })
  putCapacity(@Body() dto: UpsertCapacityDto) {
    return this.config.upsertCapacity(dto);
  }

  @Delete('station-capacity/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('ppl.config.manage', { scope: 'any' })
  deleteCapacity(@Param('id', ParseUUIDPipe) id: string) {
    return this.config.deleteCapacity(id);
  }
}

/* ------------------------------ recipe change cycle ----------------- */

@Controller('production-plans/recipe-change-proposals')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class RecipeChangeController {
  constructor(
    private readonly changes: RecipeChangeService,
    private readonly config: PlanningConfigService,
  ) {}

  @Get('settings/cfo-threshold')
  @RequirePermission('ppl.settings.view', { scope: 'any' })
  threshold() {
    return this.config.getCfoThreshold();
  }

  @Put('settings/cfo-threshold')
  @RequirePermission('ppl.settings.configure', { scope: 'any' })
  setThreshold(
    @Body() dto: CfoThresholdDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.config.setCfoThreshold(dto.threshold_pct, user.user.id);
  }

  @Get()
  @RequirePermission('ppl.recipe_change.view', { scope: 'any' })
  list(@Query() query: ListProposalsQueryDto) {
    return this.changes.list(query);
  }

  @Post()
  @RequirePermission('ppl.recipe_change.manage', { scope: 'any' })
  create(
    @Body() dto: CreateProposalDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.changes.create(dto, user);
  }

  @Get(':id')
  @RequirePermission('ppl.recipe_change.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.changes.get(id);
  }

  @Patch(':id')
  @RequirePermission('ppl.recipe_change.manage', { scope: 'any' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProposalDto,
  ) {
    return this.changes.update(id, dto);
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.recipe_change.manage', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.changes.cancel(id, user);
  }

  @Get(':id/cost-preview')
  @RequirePermission('ppl.recipe_change.view', { scope: 'any' })
  preview(@Param('id', ParseUUIDPipe) id: string) {
    return this.changes.preview(id);
  }

  @Post(':id/actions/evaluate-cost')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.recipe_change.manage', { scope: 'any' })
  evaluate(@Param('id', ParseUUIDPipe) id: string) {
    return this.changes.evaluateCost(id);
  }

  @Post(':id/trial-batches')
  @RequirePermission('ppl.recipe_change.manage', { scope: 'any' })
  trial(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TrialBatchDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.changes.addTrial(id, dto, user);
  }

  @Post(':id/sensory-evaluations')
  @RequirePermission('ppl.recipe_change.manage', { scope: 'any' })
  sensory(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SensoryEvaluationDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.changes.addSensory(id, dto, user);
  }

  @Post(':id/approvals/chef')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.recipe_change.approve_chef', { scope: 'any' })
  chef(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecisionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.changes.decideChef(id, dto, user);
  }

  @Post(':id/approvals/cfo')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.recipe_change.approve_cfo', { scope: 'any' })
  cfo(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecisionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.changes.decideCfo(id, dto, user);
  }

  @Post(':id/training-sessions')
  @RequirePermission('ppl.recipe_change.manage', { scope: 'any' })
  training(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TrainingSessionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.changes.addTraining(id, dto, user);
  }

  @Post(':id/training-sessions/:sessionId/void')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.recipe_change.manage', { scope: 'any' })
  voidTraining(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Body() dto: VoidTrainingDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.changes.voidTraining(id, sessionId, dto.reason, user);
  }

  @Post(':id/actions/publish')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.recipe_change.publish', { scope: 'any' })
  publish(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PublishProposalDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.changes.publish(id, dto.effective_date, key, user);
  }

  @Post(':id/actions/rollback')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.recipe.rollback', { scope: 'any' })
  rollback(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RollbackDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.changes.rollback(id, dto.reason, user);
  }

  @Get(':id/monitoring')
  @RequirePermission('ppl.recipe_change.view', { scope: 'any' })
  monitoring(@Param('id', ParseUUIDPipe) id: string) {
    return this.changes.monitoring(id);
  }

  @Post(':id/monitoring/extend')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.recipe_change.manage', { scope: 'any' })
  extend(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ExtendMonitoringDto,
  ) {
    return this.changes.extendMonitoring(id, dto.days);
  }

  @Post('monitoring/evaluate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.recipe_change.manage', { scope: 'any' })
  async evaluateAll() {
    return { evaluated: await this.changes.evaluateMonitoring() };
  }
}

/* ------------------------------ kitchen clarity --------------------- */

@Controller('kitchen-clarity')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ClarityController {
  constructor(private readonly clarity: ClarityService) {}

  @Get('dashboard')
  @RequirePermission('ppl.clarity.view', { scope: 'any' })
  dashboard(
    @Query() query: ClarityQueryDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.clarity.dashboard(query, scope, user);
  }

  @Get('waste-attributions')
  @RequirePermission('ppl.clarity.view_branch', { scope: 'any' })
  waste(
    @Query() query: WasteListQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.clarity.list(query, scope);
  }

  @Get('waste-attributions/unattributed')
  @RequirePermission('ppl.waste.attribute', { scope: 'any' })
  unattributed(
    @Query() query: UnattributedQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.clarity.unattributed(
      query.branch_id,
      query.overdue_only === true,
      scope,
    );
  }

  @Post('waste-attributions')
  @RequirePermission('ppl.waste.attribute', { scope: 'any' })
  attribute(
    @Body() dto: AttributeWasteDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.clarity.attribute(dto, scope, user);
  }

  @Get('alerts')
  @RequirePermission('ppl.alert.view', { scope: 'any' })
  alerts(
    @Query() query: ListAlertsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.clarity.listAlerts(query, scope);
  }

  @Post('alerts/:id/resolve')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('ppl.alert.view', { scope: 'any' })
  resolve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.clarity.resolveAlert(id, user);
  }

  @Get('improvement-actions')
  @RequirePermission('ppl.clarity.view', { scope: 'any' })
  actions(
    @Query() query: ListActionsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.clarity.listActions(query, scope);
  }

  @Post('improvement-actions')
  @RequirePermission('ppl.action.manage', { scope: 'any' })
  createAction(
    @Body() dto: CreateActionDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.clarity.createAction(dto, scope, user);
  }

  @Patch('improvement-actions/:id')
  @RequirePermission('ppl.action.manage', { scope: 'any' })
  updateAction(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateActionDto,
  ) {
    return this.clarity.updateAction(id, dto);
  }
}

/* ------------------------------ plans (last: owns :id) -------------- */

@Controller('production-plans')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ProductionPlansController {
  constructor(
    private readonly plans: PlansService,
    private readonly requirements: RequirementsService,
    private readonly scheduling: SchedulingService,
    private readonly execution: ExecutionService,
  ) {}

  @Get()
  @RequirePermission('ppl.plan.view', { scope: 'any' })
  list(
    @Query() query: ListPlansQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.plans.list(query, scope);
  }

  @Post()
  @RequirePermission('ppl.plan.create', { scope: 'any' })
  create(
    @Body() dto: CreatePlanDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.plans.create(dto, scope, user);
  }

  @Get(':id')
  @RequirePermission('ppl.plan.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.plans.get(id, scope);
  }

  @Post(':id/lines')
  @RequirePermission('ppl.plan.update', { scope: 'any' })
  addLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PlanLineInputDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.plans.addLine(id, dto, scope);
  }

  @Patch(':id/lines/:lineId')
  @RequirePermission('ppl.plan.update', { scope: 'any' })
  updateLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: UpdatePlanLineDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.plans.updateLine(id, lineId, dto, scope);
  }

  @Delete(':id/lines/:lineId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('ppl.plan.update', { scope: 'any' })
  removeLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.plans.removeLine(id, lineId, scope);
  }

  @Post(':id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.plan.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.plans.approve(id, scope, user);
  }

  @Post(':id/actions/freeze')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.plan.freeze', { scope: 'any' })
  freeze(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.plans.freeze(id, scope, user);
  }

  @Post(':id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.plan.update', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelPlanDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.plans.cancel(id, dto.reason, scope);
  }

  @Post(':id/actions/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.plan.update', { scope: 'any' })
  close(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.plans.close(id, scope);
  }

  @Post(':id/actions/revise')
  @RequirePermission('ppl.plan.create', { scope: 'any' })
  revise(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.plans.revise(id, scope, user);
  }

  @Get(':id/snapshots')
  @RequirePermission('ppl.plan.view', { scope: 'any' })
  snapshots(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.plans.snapshots(id, scope);
  }

  /* requirements and suggestions */

  @Post(':id/requirements/calculate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.requirement.manage', { scope: 'any' })
  calculate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.requirements.calculate(id, scope);
  }

  @Get(':id/requirements')
  @RequirePermission('ppl.plan.view', { scope: 'any' })
  requirementsList(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.requirements.list(id, scope);
  }

  @Post(':id/suggestions/generate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.requirement.manage', { scope: 'any' })
  generate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.requirements.generate(id, scope);
  }

  @Get(':id/suggestions')
  @RequirePermission('ppl.plan.view', { scope: 'any' })
  suggestions(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.requirements.suggestions(id, scope);
  }

  @Post(':id/suggestions/:sid/dismiss')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.requirement.manage', { scope: 'any' })
  dismiss(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('sid', ParseUUIDPipe) sid: string,
    @Body() dto: DismissSuggestionDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.requirements.dismiss(id, sid, dto, scope, user);
  }

  @Post(':id/suggestions/:sid/convert')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.requirement.manage', { scope: 'any' })
  convert(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('sid', ParseUUIDPipe) sid: string,
    @Body() dto: ConvertSuggestionDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.requirements.convert(id, sid, dto, scope, user);
  }

  /* schedule, bottlenecks, prep sheets */

  @Post(':id/schedule')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.schedule.manage', { scope: 'any' })
  schedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ScheduleDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.scheduling.schedule(id, dto.confirm_overload === true, scope);
  }

  @Get(':id/schedule')
  @RequirePermission('ppl.plan.view', { scope: 'any' })
  slots(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ScheduleQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.scheduling.slots(id, scope, query.date, query.station_id);
  }

  @Get(':id/bottlenecks')
  @RequirePermission('ppl.plan.view', { scope: 'any' })
  bottlenecks(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PlanDateQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.scheduling.bottlenecks(id, scope, query.date);
  }

  @Patch(':id/schedule/:slotId')
  @RequirePermission('ppl.schedule.manage', { scope: 'any' })
  reschedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('slotId', ParseUUIDPipe) slotId: string,
    @Body() dto: RescheduleSlotDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.scheduling.reschedule(id, slotId, dto, scope);
  }

  @Post(':id/prep-sheets/generate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.prepsheet.issue', { scope: 'any' })
  generateSheets(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.scheduling.generateSheets(id, scope);
  }

  @Get(':id/prep-sheets')
  @RequirePermission('ppl.prepsheet.view', { scope: 'any' })
  sheets(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ScheduleQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.scheduling.sheets(id, scope, query.date, query.station_id);
  }

  @Post(':id/prep-sheets/:sheetId/issue')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.prepsheet.issue', { scope: 'any' })
  issueSheet(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('sheetId', ParseUUIDPipe) sheetId: string,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.scheduling.issueSheet(id, sheetId, scope, user);
  }

  /* execution and plan vs actual */

  @Post(':id/lines/:lineId/links')
  @RequirePermission('ppl.execution.manage', { scope: 'any' })
  createLink(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: CreateLinkDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.execution.createLink(id, lineId, dto, scope, user);
  }

  @Patch(':id/links/:linkId')
  @RequirePermission('ppl.execution.manage', { scope: 'any' })
  updateLink(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('linkId', ParseUUIDPipe) linkId: string,
    @Body() dto: UpdateLinkDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.execution.updateLink(id, linkId, dto, scope);
  }

  @Delete(':id/links/:linkId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('ppl.execution.manage', { scope: 'any' })
  deleteLink(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('linkId', ParseUUIDPipe) linkId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.execution.deleteLink(id, linkId, scope);
  }

  @Post(':id/actions/sync-actuals')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ppl.execution.manage', { scope: 'any' })
  sync(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.execution.sync(id, scope);
  }

  @Get(':id/plan-vs-actual')
  @RequirePermission('ppl.plan.view', { scope: 'any' })
  planVsActual(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PlanDateQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.execution.planVsActual(id, scope, query.date);
  }
}
