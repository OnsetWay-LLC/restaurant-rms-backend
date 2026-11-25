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
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { canSeeBalance, requireKey } from './common/loyalty-util';
import {
  AdjustPointsDto,
  AvailableRewardsQueryDto,
  CancelRewardRedemptionDto,
  CreateBonusRuleDto,
  CreateRewardDto,
  DecideAdjustmentDto,
  EnrollDto,
  ExpiringQueryDto,
  ExtendLotDto,
  GrantTierDto,
  ListAdjustmentsQueryDto,
  ListRewardRedemptionsQueryDto,
  ListRewardsQueryDto,
  PageQueryDto,
  PreviewRedemptionDto,
  RecomputeQueryDto,
  RedeemRewardDto,
  ReportQueryDto,
  SetBranchProgramDto,
  SetCategoryRateDto,
  SetPinDto,
  SetTierMultiplierDto,
  TransactionsQueryDto,
  UnenrollDto,
  UpdateBonusRuleDto,
  UpdateCategoryRateDto,
  UpdateLoyaltySettingsDto,
  UpdateRewardDto,
} from './dto/loyalty.dto';
import { LoyaltyJobsService } from './jobs/loyalty-jobs.service';
import {
  reportToCsv,
  LoyaltyReportsService,
} from './reports/loyalty-reports.service';
import type { ReportResult } from './reports/loyalty-reports.service';
import { AccountService } from './points/account.service';
import { BonusService } from './points/bonus.service';
import { LoyaltyService } from './points/loyalty.service';
import { RedeemService } from './points/redeem.service';
import { RewardsService } from './points/rewards.service';
import { LoyaltyConfigService } from './settings/loyalty-config.service';
import { LoyaltySettingsService } from './settings/loyalty-settings.service';

/* JSON by default, CSV with ?format=csv (same data) */
function sendReport(
  res: Response,
  result: ReportResult,
  format: 'json' | 'csv' | undefined,
): ReportResult | string {
  if (format !== 'csv') return result;

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="loyalty-${result.report}.csv"`,
  );

  return reportToCsv(result);
}

/* ------------------------------ settings ------------------------------- */

@Controller('loyalty')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class LoyaltySettingsController {
  constructor(
    private readonly config: LoyaltyConfigService,
    private readonly settings: LoyaltySettingsService,
    private readonly bonus: BonusService,
    private readonly jobs: LoyaltyJobsService,
    private readonly accounts: AccountService,
  ) {}

  @Get('settings')
  @RequirePermission('loy.view', { scope: 'any' })
  getSettings() {
    return this.config.get();
  }

  @Put('settings')
  @RequirePermission('loy.settings', { scope: 'any' })
  updateSettings(
    @Body() dto: UpdateLoyaltySettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.config.update(dto, user);
  }

  @Get('settings/history')
  @RequirePermission('loy.settings', { scope: 'any' })
  settingsHistory(@Query() query: PageQueryDto) {
    return this.settings.history(query.page ?? 1, query.limit ?? 50);
  }

  @Delete('settings/upcoming/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('loy.settings', { scope: 'any' })
  cancelUpcoming(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.config.cancelUpcoming(id, user);
  }

  @Get('branches')
  @RequirePermission('loy.settings', { scope: 'any' })
  listBranches() {
    return this.config.listBranches();
  }

  @Put('branches/:branchId')
  @RequirePermission('loy.settings', { scope: 'any' })
  setBranch(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: SetBranchProgramDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.config.setBranch(branchId, dto.enabled, user, scope);
  }

  @Get('category-rates')
  @RequirePermission('loy.view', { scope: 'any' })
  listCategoryRates() {
    return this.config.listCategoryRates();
  }

  @Post('category-rates')
  @RequirePermission('loy.settings', { scope: 'any' })
  setCategoryRate(
    @Body() dto: SetCategoryRateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.config.setCategoryRate(dto, user);
  }

  @Patch('category-rates/:id')
  @RequirePermission('loy.settings', { scope: 'any' })
  updateCategoryRate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCategoryRateDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.config.updateCategoryRate(id, dto, user);
  }

  @Delete('category-rates/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('loy.settings', { scope: 'any' })
  deleteCategoryRate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.config.deleteCategoryRate(id, user);
  }

  @Get('tiers')
  @RequirePermission('loy.view', { scope: 'any' })
  listTiers() {
    return this.config.listTiers();
  }

  @Put('tiers/:tierId/multiplier')
  @RequirePermission('loy.settings', { scope: 'any' })
  setTierMultiplier(
    @Param('tierId', ParseUUIDPipe) tierId: string,
    @Body() dto: SetTierMultiplierDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.config.setTierMultiplier(tierId, dto.earn_multiplier, user);
  }

  @Get('bonus-rules')
  @RequirePermission('loy.view', { scope: 'any' })
  listBonusRules() {
    return this.bonus.list();
  }

  @Post('bonus-rules')
  @RequirePermission('loy.settings', { scope: 'any' })
  createBonusRule(
    @Body() dto: CreateBonusRuleDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.bonus.create(dto, user);
  }

  @Patch('bonus-rules/:id')
  @RequirePermission('loy.settings', { scope: 'any' })
  updateBonusRule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateBonusRuleDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.bonus.update(id, dto, user);
  }

  /* ---------------------------- adjustments --------------------------- */

  @Get('adjustments')
  @RequirePermission('loy.adjust', { scope: 'any' })
  listAdjustments(@Query() query: ListAdjustmentsQueryDto) {
    return this.accounts.listAdjustments(query);
  }

  @Post('adjustments/:id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('loy.settings', { scope: 'any' })
  approveAdjustment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideAdjustmentDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.accounts.decideAdjustment(id, true, dto.note, user);
  }

  @Post('adjustments/:id/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('loy.settings', { scope: 'any' })
  rejectAdjustment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideAdjustmentDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.accounts.decideAdjustment(id, false, dto.note, user);
  }

  @Post('lots/:lotId/actions/extend-expiry')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('loy.adjust', { scope: 'any' })
  extendLot(
    @Param('lotId', ParseUUIDPipe) lotId: string,
    @Body() dto: ExtendLotDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.accounts.extendLot(lotId, dto, user);
  }

  @Post('actions/recompute-all')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('loy.settings', { scope: 'any' })
  recomputeAll(
    @Query() query: RecomputeQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.accounts.recomputeAll(query.fix === true, user);
  }

  /* runs the daily jobs now (expiry, revaluation, bonuses, gift-card expiry) */
  @Post('jobs/actions/run')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('loy.settings', { scope: 'any' })
  async runJobs() {
    const summary = await this.jobs.tick();

    return (
      summary ?? { skipped: true, message: 'A run is already in progress.' }
    );
  }
}

/* -------------------------- redemption / rewards ------------------------ */

@Controller('loyalty')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class LoyaltyRedeemController {
  constructor(
    private readonly redeem: RedeemService,
    private readonly rewards: RewardsService,
    private readonly facade: LoyaltyService,
  ) {}

  /* what the till shows before the cashier asks for points */
  @Post('actions/preview-redemption')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('loy.redeem', { scope: 'any' })
  preview(@Body() dto: PreviewRedemptionDto) {
    return this.redeem.previewRedemption({
      customerId: dto.customer_id,
      branchId: dto.branch_id,
      orderId: dto.order_id,
      eligibleAmount: dto.eligible_amount,
      billRemaining: dto.bill_remaining,
      requestedPoints: dto.requested_points,
      offersStackable: dto.offers_stackable,
    });
  }

  @Get('rewards')
  @RequirePermission('loy.view', { scope: 'any' })
  listRewards(@Query() query: ListRewardsQueryDto) {
    return this.rewards.list(query);
  }

  @Get('rewards/:id')
  @RequirePermission('loy.view', { scope: 'any' })
  getReward(@Param('id', ParseUUIDPipe) id: string) {
    return this.rewards.get(id);
  }

  @Post('rewards')
  @RequirePermission('loy.reward.manage', { scope: 'any' })
  createReward(
    @Body() dto: CreateRewardDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.rewards.create(dto, user);
  }

  @Patch('rewards/:id')
  @RequirePermission('loy.reward.manage', { scope: 'any' })
  updateReward(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRewardDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.rewards.update(id, dto, user);
  }

  @Delete('rewards/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('loy.reward.manage', { scope: 'any' })
  deactivateReward(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.rewards.deactivate(id, user);
  }

  @Post('rewards/:id/actions/redeem')
  @RequirePermission('loy.redeem', { scope: 'any' })
  redeemReward(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RedeemRewardDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    void scope;

    return this.facade.redeemRewardStandalone({
      rewardId: id,
      customerId: dto.customer_id,
      branchId: dto.branch_id,
      orderId: dto.order_id,
      userId: user.claims.sub,
      idempotencyKey: requireKey(key),
      pin: dto.pin,
      phoneLast4: dto.phone_last4,
    });
  }

  @Get('reward-redemptions')
  @RequirePermission('loy.view', { scope: 'any' })
  listRedemptions(@Query() query: ListRewardRedemptionsQueryDto) {
    return this.rewards.listRedemptions(query);
  }

  @Post('reward-redemptions/:id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('loy.reward.manage', { scope: 'any' })
  cancelRedemption(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelRewardRedemptionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.rewards.cancelRedemption(id, dto.reason, user, scope);
  }
}

/* ----------------------------- customer file --------------------------- */

@Controller('customers/:customerId/loyalty')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CustomerLoyaltyController {
  constructor(
    private readonly accounts: AccountService,
    private readonly rewards: RewardsService,
    private readonly reports: LoyaltyReportsService,
  ) {}

  /* the waiter sees the tier only; the till sees the full balance */
  @Get()
  @RequirePermission('loy.view', { scope: 'any' })
  summary(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.accounts.summary(customerId, canSeeBalance(user));
  }

  @Get('progress')
  @RequirePermission('loy.view', { scope: 'any' })
  progress(@Param('customerId', ParseUUIDPipe) customerId: string) {
    return this.accounts.progress(customerId);
  }

  @Get('rewards')
  @RequirePermission('loy.redeem', { scope: 'any' })
  availableRewards(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Query() query: AvailableRewardsQueryDto,
  ) {
    return this.rewards.available(customerId, query.branch_id);
  }

  @Get('transactions')
  @RequirePermission('loy.redeem', { scope: 'any' })
  transactions(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Query() query: TransactionsQueryDto,
  ) {
    return this.accounts.transactions(customerId, query);
  }

  @Get('lots')
  @RequirePermission('loy.redeem', { scope: 'any' })
  lots(@Param('customerId', ParseUUIDPipe) customerId: string) {
    return this.accounts.lots(customerId);
  }

  @Get('statement')
  @RequirePermission('loy.view', { scope: 'any' })
  async statement(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Query() query: ReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return sendReport(
      res,
      await this.reports.statement(customerId, query),
      query.format,
    );
  }

  @Post('actions/enroll')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('loy.redeem', { scope: 'any' })
  enroll(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: EnrollDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.accounts.enroll(customerId, dto, user, scope);
  }

  @Post('actions/unenroll')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('loy.adjust', { scope: 'any' })
  unenroll(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: UnenrollDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.accounts.unenroll(customerId, dto.reason, user);
  }

  @Post('adjustments')
  @RequirePermission('loy.adjust', { scope: 'any' })
  adjust(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: AdjustPointsDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.accounts.adjust(customerId, dto, requireKey(key), user, scope);
  }

  @Put('pin')
  @RequirePermission('loy.redeem', { scope: 'any' })
  setPin(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: SetPinDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.accounts.setPin(customerId, dto, user);
  }

  @Delete('pin')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('loy.adjust', { scope: 'any' })
  clearPin(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.accounts.clearPin(customerId, user);
  }

  @Post('actions/recompute')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('loy.adjust', { scope: 'any' })
  recompute(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Query() query: RecomputeQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.accounts.recompute(customerId, query.fix === true, user);
  }

  @Get('tier-grants')
  @RequirePermission('loy.view', { scope: 'any' })
  listGrants(@Param('customerId', ParseUUIDPipe) customerId: string) {
    return this.accounts.listGrants(customerId);
  }

  @Post('tier-grants')
  @RequirePermission('loy.tier.grant', { scope: 'any' })
  grantTier(
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: GrantTierDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.accounts.grantTier(customerId, dto, user);
  }
}

@Controller('loyalty/tier-grants')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TierGrantsController {
  constructor(private readonly accounts: AccountService) {}

  @Delete(':grantId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('loy.tier.grant', { scope: 'any' })
  revoke(
    @Param('grantId', ParseUUIDPipe) grantId: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.accounts.revokeGrant(grantId, user);
  }
}

/* -------------------------------- reports ------------------------------ */

@Controller('loyalty/reports')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class LoyaltyReportsController {
  constructor(private readonly reports: LoyaltyReportsService) {}

  @Get('movement')
  @RequirePermission('loy.reports', { scope: 'any' })
  async movement(
    @Query() query: ReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return sendReport(res, await this.reports.movement(query), query.format);
  }

  @Get('reconciliation')
  @RequirePermission('loy.reports', { scope: 'any' })
  async reconciliation(
    @Query() query: ReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return sendReport(
      res,
      await this.reports.reconciliation(query),
      query.format,
    );
  }

  @Get('exceptions')
  @RequirePermission('loy.reports', { scope: 'any' })
  async exceptions(
    @Query() query: ReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return sendReport(res, await this.reports.exceptions(query), query.format);
  }

  @Get('expiring-by-month')
  @RequirePermission('loy.reports', { scope: 'any' })
  async expiringByMonth(
    @Query() query: ReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return sendReport(
      res,
      await this.reports.expiringByMonth(query),
      query.format,
    );
  }

  @Get('expiring-customers')
  @RequirePermission('loy.reports', { scope: 'any' })
  async expiringCustomers(
    @Query() query: ExpiringQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return sendReport(
      res,
      await this.reports.expiringCustomers(query),
      query.format,
    );
  }

  @Get('members-vs-non-members')
  @RequirePermission('loy.reports', { scope: 'any' })
  async members(
    @Query() query: ReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return sendReport(
      res,
      await this.reports.membersVsNonMembers(query),
      query.format,
    );
  }

  @Get('tier-distribution')
  @RequirePermission('loy.reports', { scope: 'any' })
  async tiers(
    @Query() query: ReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return sendReport(res, await this.reports.tierDistribution(), query.format);
  }

  @Get('absentees')
  @RequirePermission('loy.reports', { scope: 'any' })
  async absentees(
    @Query() query: ReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return sendReport(res, await this.reports.absentees(query), query.format);
  }
}
