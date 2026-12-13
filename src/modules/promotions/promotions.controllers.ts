import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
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

import { CouponsService } from './coupons.service';
import {
  ApprovePromotionDto,
  CreateExceptionRequestDto,
  CreatePromotionDto,
  CreateRuleDto,
  DecideExceptionDto,
  ListPromotionsQueryDto,
  MarginSimulationDto,
  PauseDto,
  PublishPromotionDto,
  RejectPromotionDto,
  ReplaceBenefitsDto,
  ReplaceConditionsDto,
  ReplaceConflictsDto,
  ReplaceCustomerScopeDto,
  ReplaceLimitsDto,
  ReplaceMarginPoliciesDto,
  ReplaceScheduleDto,
  ReplaceScopeDto,
  ReplaceSlotsDto,
  ReplaceStackingDto,
  ReplaceTiersDto,
  RollbackDto,
  SubmitPromotionDto,
  UpdatePromoSettingsDto,
  UpdatePromotionDto,
} from './dto/promotion.dto';
import {
  ApplyOrderDto,
  CreateBatchDto,
  CreateCouponDto,
  DateRangeQueryDto,
  DiscountCapacityQueryDto,
  EvaluateDto,
  ListAlertsQueryDto,
  ListApplicationsQueryDto,
  ListCouponsQueryDto,
  ListVariancesQueryDto,
  PreviewDto,
  RedeemCouponDto,
  ReverseOrderDto,
  ReviewVarianceDto,
  StartSimulationDto,
  SyncQueryDto,
  UpdateCouponDto,
  ValidateCouponDto,
} from './dto/runtime.dto';
import { PromotionExceptionsService } from './promotion-exceptions.service';
import { PromotionLifecycleService } from './promotion-lifecycle.service';
import { PromotionMarginService } from './promotion-margin.service';
import { PromotionReportsService } from './promotion-reports.service';
import { PromotionSettingsService } from './promotion-settings.service';
import { PromotionSimulationService } from './promotion-simulation.service';
import { PromotionsAdminService } from './promotions-admin.service';
import { PromotionsService } from './promotions.service';
import type { EvaluateInput, EvaluateOutput } from './promotions.service';

function requireKey(key: string | undefined): string {
  if (!key || key.length < 8 || key.length > 100) {
    throw new BadRequestException({
      code: 'IDEMPOTENCY_KEY_INVALID',
      message: 'The Idempotency-Key header (8 to 100 characters) is required.',
    });
  }

  return key;
}

function toInput(dto: EvaluateDto): EvaluateInput {
  return {
    orderId: dto.order_id,
    lines: dto.lines,
    customerId: dto.customer_id,
    branchId: dto.branch_id,
    channel: dto.channel,
    orderType: dto.order_type,
    now: dto.opened_at ? new Date(dto.opened_at) : undefined,
    couponCodes: dto.coupon_codes,
    deliveryFee: dto.delivery_fee,
    paymentMethod: dto.payment_method,
    manualDiscountTotal: dto.manual_discount_total,
  };
}

/* B21: flat, additive fields next to the existing `result` (nothing removed) */
function shaped(out: EvaluateOutput, withTrace: boolean | undefined) {
  const base: EvaluateOutput = withTrace
    ? out
    : { ...out, result: { ...out.result, decision_trace: [] } };

  return {
    ...base,
    applications: out.result.applied.map((a) => ({
      promotion_id: a.promotion_id,
      promotion_code: a.code,
      promotion_name: a.name_ar,
      coupon_code: a.coupon_code,
      discount_amount: a.total_discount,
      line_ids: [...new Set(a.lines.map((l) => l.line_key))],
      status: 'pending',
    })),
    total_discount: out.result.totals.total_promo_discount,
    hints: out.result.hints,
  };
}

/* ------------------------------------------------------------------ */
/* Static /promotions/* routes. Registered BEFORE the :id controller.  */
/* ------------------------------------------------------------------ */

@Controller('promotions')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PromotionsRuntimeController {
  constructor(
    private readonly promotions: PromotionsService,
    private readonly settings: PromotionSettingsService,
    private readonly margin: PromotionMarginService,
    private readonly admin: PromotionsAdminService,
    private readonly reports: PromotionReportsService,
    private readonly exceptions: PromotionExceptionsService,
  ) {}

  @Post('evaluate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.evaluate', { scope: 'any' })
  async evaluate(@Body() dto: EvaluateDto) {
    return this.promotions.withTransaction(async (trx) =>
      shaped(
        await this.promotions.evaluateOrder(trx, toInput(dto)),
        dto.include_trace,
      ),
    );
  }

  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.simulate', { scope: 'any' })
  async preview(@Body() dto: PreviewDto) {
    return this.promotions.withTransaction(async (trx) =>
      shaped(
        await this.promotions.evaluateOrder(trx, {
          ...toInput(dto.cart),
          promotionId: dto.promotion_id,
        }),
        true,
      ),
    );
  }

  @Get('sync')
  @RequirePermission('promotion.evaluate', { scope: 'any' })
  sync(@Query() query: SyncQueryDto) {
    return this.promotions.sync(query.branch_id);
  }

  @Get('discount-capacity')
  @RequirePermission('promotion.evaluate', { scope: 'any' })
  capacity(@Query() query: DiscountCapacityQueryDto) {
    return this.promotions.withTransaction((trx) =>
      this.promotions.discountCapacity(trx, query.order_id),
    );
  }

  @Get('settings')
  @RequirePermission('promotion.view', { scope: 'any' })
  getSettings() {
    return this.settings.get();
  }

  @Put('settings')
  @RequirePermission('promotion.settings.manage')
  updateSettings(
    @Body() dto: UpdatePromoSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.settings.update(dto, user);
  }

  @Get('margin-policies')
  @RequirePermission('promotion.view', { scope: 'any' })
  marginPolicies() {
    return this.margin.listPolicies();
  }

  @Put('margin-policies')
  @RequirePermission('promotion.margin.manage')
  replaceMarginPolicies(
    @Body() dto: ReplaceMarginPoliciesDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.margin.replacePolicies(dto, user);
  }

  @Get('conflicts')
  @RequirePermission('promotion.view', { scope: 'any' })
  conflicts() {
    return this.admin.listConflicts();
  }

  @Put('conflicts')
  @RequirePermission('promotion.stacking.manage')
  replaceConflicts(
    @Body() dto: ReplaceConflictsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.replaceConflicts(dto, user);
  }

  @Get('performance')
  @RequirePermission('promotion.report.view', { scope: 'any' })
  performance(@Query() query: DateRangeQueryDto) {
    return this.reports.performance(query);
  }

  @Get('reports/cost')
  @RequirePermission('report.promotion_cost.view', { scope: 'any' })
  cost(@Query() query: DateRangeQueryDto) {
    return this.reports.costReport(query);
  }

  @Get('applications')
  @RequirePermission('promotion.audit.view', { scope: 'any' })
  applications(@Query() query: ListApplicationsQueryDto) {
    return this.reports.applications(query);
  }

  @Get('applications/:id')
  @RequirePermission('promotion.audit.view', { scope: 'any' })
  application(@Param('id', ParseUUIDPipe) id: string) {
    return this.reports.application(id);
  }

  @Get('offline-variances')
  @RequirePermission('promotion.variance.review', { scope: 'any' })
  variances(@Query() query: ListVariancesQueryDto) {
    return this.reports.variances(query);
  }

  @Post('offline-variances/:id/review')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.variance.review', { scope: 'any' })
  reviewVariance(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReviewVarianceDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.reports.reviewVariance(id, dto, user);
  }

  @Get('alerts')
  @RequirePermission('promotion.report.view', { scope: 'any' })
  alerts(@Query() query: ListAlertsQueryDto) {
    return this.reports.alerts(query);
  }

  @Post('alerts/:id/acknowledge')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.report.view', { scope: 'any' })
  acknowledgeAlert(@Param('id') id: string) {
    return this.reports.acknowledgeAlert(id);
  }

  @Post('exception-requests')
  @RequirePermission('promotion.exception.request', { scope: 'any' })
  createException(
    @Body() dto: CreateExceptionRequestDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.exceptions.create(dto, user, scope);
  }

  @Get('exception-requests')
  @RequirePermission('promotion.exception.request', { scope: 'any' })
  listExceptions(
    @Query('status') status: string | undefined,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.exceptions.list(status, scope);
  }

  @Post('exception-requests/:id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.approve')
  approveException(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideExceptionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.exceptions.decide(id, true, dto, user);
  }

  @Post('exception-requests/:id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.approve')
  rejectException(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideExceptionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.exceptions.decide(id, false, dto, user);
  }
}

/* --------------------------- order integration --------------------- */

@Controller('orders/:orderId/promotion-applications')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class OrderPromotionsController {
  constructor(
    private readonly promotions: PromotionsService,
    private readonly reports: PromotionReportsService,
  ) {}

  @Get()
  @RequirePermission('promotion.view', { scope: 'any' })
  list(@Param('orderId', ParseUUIDPipe) orderId: string) {
    return this.reports.orderApplications(orderId);
  }

  /* apply / commit / reverse are what POS calls internally; exposed for testing and back-office */
  @Post('apply')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.evaluate', { scope: 'any' })
  apply(
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Body() dto: ApplyOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.promotions.withTransaction((trx) =>
      this.promotions.applyToOrder(trx, orderId, {
        couponCodes: dto.coupon_codes,
        paymentMethod: dto.payment_method,
        userId: user.claims.sub,
        now: dto.opened_at ? new Date(dto.opened_at) : undefined,
      }),
    );
  }

  @Post('commit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.approve')
  commit(
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.promotions.withTransaction((trx) =>
      this.promotions.commitOrder(trx, orderId, { userId: user.claims.sub }),
    );
  }

  @Post('reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.approve')
  reverse(
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Body() dto: ReverseOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.promotions.withTransaction((trx) =>
      this.promotions.reverse(trx, orderId, dto.reason, user.claims.sub),
    );
  }
}

/* ------------------------------ coupons ----------------------------- */

@Controller('coupons')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CouponsController {
  constructor(
    private readonly coupons: CouponsService,
    private readonly promotions: PromotionsService,
  ) {}

  @Get()
  @RequirePermission('coupon.view', { scope: 'any' })
  list(@Query() query: ListCouponsQueryDto) {
    return this.coupons.list(query);
  }

  @Post()
  @RequirePermission('coupon.manage')
  create(
    @Body() dto: CreateCouponDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.coupons.create(dto, user);
  }

  @Post('batches')
  @RequirePermission('coupon.generate')
  createBatch(
    @Body() dto: CreateBatchDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.coupons.createBatch(dto, user);
  }

  @Get('batches')
  @RequirePermission('coupon.view', { scope: 'any' })
  batches() {
    return this.coupons.listBatches();
  }

  @Get('batches/:batchId/export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @RequirePermission('coupon.generate')
  exportBatch(@Param('batchId', ParseUUIDPipe) batchId: string) {
    return this.coupons.exportBatchCsv(batchId);
  }

  @Post('validate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('coupon.validate', { scope: 'any' })
  validate(@Body() dto: ValidateCouponDto) {
    return this.promotions.withTransaction((trx) =>
      this.promotions.validateCoupon(trx, {
        code: dto.code,
        branchId: dto.branch_id,
        channel: dto.channel,
        customerId: dto.customer_id,
        orderId: dto.order_id,
        lines: dto.lines,
        reserve: dto.reserve,
      }),
    );
  }

  @Post('redeem')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('coupon.redeem', { scope: 'any' })
  redeem(
    @Body() dto: RedeemCouponDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    const idempotencyKey = requireKey(key);

    return this.promotions.withTransaction((trx) =>
      this.promotions.redeemCoupon(trx, {
        code: dto.code,
        orderId: dto.order_id,
        customerId: dto.customer_id ?? null,
        userId: user.claims.sub,
        idempotencyKey,
      }),
    );
  }

  @Get(':id')
  @RequirePermission('coupon.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.coupons.get(id);
  }

  @Patch(':id')
  @RequirePermission('coupon.manage')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCouponDto) {
    return this.coupons.update(id, dto);
  }
}

/* ------------------------- promotion by id -------------------------- */

@Controller('promotions')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PromotionsController {
  constructor(
    private readonly admin: PromotionsAdminService,
    private readonly lifecycle: PromotionLifecycleService,
    private readonly margin: PromotionMarginService,
    private readonly simulations: PromotionSimulationService,
    private readonly reports: PromotionReportsService,
  ) {}

  @Post()
  @RequirePermission('promotion.create')
  create(
    @Body() dto: CreatePromotionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.create(dto, user);
  }

  @Get()
  @RequirePermission('promotion.view', { scope: 'any' })
  list(
    @Query() query: ListPromotionsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.admin.list(query, scope);
  }

  @Get(':id')
  @RequirePermission('promotion.view', { scope: 'any' })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.get(id);
  }

  @Patch(':id')
  @RequirePermission('promotion.update')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePromotionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.update(id, dto, user);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('promotion.update')
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.remove(id, user);
  }

  @Get(':id/definition')
  @RequirePermission('promotion.view', { scope: 'any' })
  definition(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.definition(id);
  }

  /* ---- versions ---- */

  @Post(':id/versions')
  @RequirePermission('promotion.update')
  newVersion(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.newVersion(id, user);
  }

  @Get(':id/versions')
  @RequirePermission('promotion.view', { scope: 'any' })
  versions(@Param('id', ParseUUIDPipe) id: string) {
    return this.lifecycle.versions(id);
  }

  @Post(':id/versions/:versionId/rollback')
  @RequirePermission('promotion.rollback')
  rollback(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Body() dto: RollbackDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.lifecycle.rollback(id, versionId, dto.reason, user);
  }

  /* ---- rules ---- */

  @Post(':id/rules')
  @RequirePermission('promotion.update')
  addRule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateRuleDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.addRule(id, dto, user);
  }

  @Delete(':id/rules/:ruleId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('promotion.update')
  removeRule(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('ruleId', ParseUUIDPipe) ruleId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.removeRule(id, ruleId, user);
  }

  @Put(':id/rules/:ruleId/conditions')
  @RequirePermission('promotion.update')
  conditions(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('ruleId', ParseUUIDPipe) ruleId: string,
    @Body() dto: ReplaceConditionsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.replaceConditions(id, ruleId, dto.root, user);
  }

  @Put(':id/rules/:ruleId/benefits')
  @RequirePermission('promotion.update')
  benefits(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('ruleId', ParseUUIDPipe) ruleId: string,
    @Body() dto: ReplaceBenefitsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.replaceBenefits(id, ruleId, dto, user);
  }

  /* ---- scope, schedule, limits ---- */

  @Put(':id/schedule')
  @RequirePermission('promotion.update')
  schedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplaceScheduleDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.replaceSchedule(id, dto, user);
  }

  @Put(':id/scope')
  @RequirePermission('promotion.update')
  scope(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplaceScopeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.replaceScope(id, dto, user);
  }

  @Put(':id/customer-scope')
  @RequirePermission('promotion.update')
  customerScope(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplaceCustomerScopeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.replaceCustomerScope(id, dto, user);
  }

  @Put(':id/limits')
  @RequirePermission('promotion.update')
  limits(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplaceLimitsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.replaceLimits(id, dto, user);
  }

  @Put(':id/tiers')
  @RequirePermission('promotion.update')
  tiers(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplaceTiersDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.replaceTiers(id, dto, user);
  }

  @Put(':id/slots')
  @RequirePermission('promotion.update')
  slots(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplaceSlotsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.replaceSlots(id, dto, user);
  }

  @Put(':id/stacking')
  @RequirePermission('promotion.stacking.manage')
  stacking(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplaceStackingDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.admin.replaceStacking(id, dto, user);
  }

  /* ---- lifecycle ---- */

  @Post(':id/submit')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.submit')
  submit(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SubmitPromotionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.lifecycle.submit(id, dto.note, user);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.approve')
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApprovePromotionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.lifecycle.approve(id, 'operations', dto, user);
  }

  @Post(':id/approve-finance')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.approve.finance')
  approveFinance(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApprovePromotionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.lifecycle.approve(id, 'finance', dto, user);
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.approve')
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectPromotionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.lifecycle.reject(id, dto, user);
  }

  @Post(':id/publish')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.publish')
  publish(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PublishPromotionDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.lifecycle.publish(id, dto, user);
  }

  @Post(':id/pause')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.publish')
  pause(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PauseDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.lifecycle.pause(id, dto.reason, user);
  }

  @Post(':id/resume')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.publish')
  resume(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.lifecycle.resume(id, user);
  }

  @Post(':id/archive')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.publish')
  archive(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.lifecycle.archive(id, user);
  }

  @Get(':id/approvals')
  @RequirePermission('promotion.view', { scope: 'any' })
  approvals(@Param('id', ParseUUIDPipe) id: string) {
    return this.lifecycle.approvalSummary(id);
  }

  /* ---- checks and reports ---- */

  @Post(':id/margin-simulation')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('promotion.simulate', { scope: 'any' })
  marginSimulation(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MarginSimulationDto,
  ) {
    return this.margin.simulate(id, dto.branch_ids);
  }

  @Post(':id/simulations')
  @RequirePermission('promotion.simulate', { scope: 'any' })
  startSimulation(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StartSimulationDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.simulations.start(id, dto, user);
  }

  @Get(':id/simulations')
  @RequirePermission('promotion.simulate', { scope: 'any' })
  listSimulations(@Param('id', ParseUUIDPipe) id: string) {
    return this.simulations.list(id);
  }

  @Get(':id/simulations/:simulationId')
  @RequirePermission('promotion.simulate', { scope: 'any' })
  getSimulation(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('simulationId', ParseUUIDPipe) simulationId: string,
  ) {
    return this.simulations.get(id, simulationId);
  }

  @Get(':id/usage')
  @RequirePermission('promotion.report.view', { scope: 'any' })
  usage(@Param('id', ParseUUIDPipe) id: string) {
    return this.admin.usage(id);
  }

  @Get(':id/performance')
  @RequirePermission('promotion.report.view', { scope: 'any' })
  performance(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: DateRangeQueryDto,
  ) {
    return this.reports.performanceById(id, query);
  }

  @Get(':id/timeseries')
  @RequirePermission('promotion.report.view', { scope: 'any' })
  timeseries(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: DateRangeQueryDto,
  ) {
    return this.reports.timeseriesById(id, query);
  }

  @Get(':id/audit')
  @RequirePermission('promotion.audit.view', { scope: 'any' })
  audit(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: DateRangeQueryDto,
  ) {
    return this.reports.auditEvents(id, query);
  }
}
