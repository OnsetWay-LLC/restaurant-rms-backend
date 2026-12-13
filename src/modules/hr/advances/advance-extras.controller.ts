import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { SelfService } from '../../../auth/decorators/self-service.decorator';

import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { IdempotencyService } from '../../purchasing/common/idempotency.service';

import { AdvanceFollowupService } from './advance-followup.service';
import type {
  AdvanceDashboard,
  MyAdvanceSummary,
  OverdueInstallment,
  PlanChange,
} from './advance-followup.service';
import { AdvancePolicyService } from './advance-policy.service';
import type {
  AdvancePolicy,
  EligibilityResult,
} from './advance-policy.service';
import {
  DashboardQueryDto,
  DeferInstallmentDto,
  EligibilityCheckDto,
  OverdueQueryDto,
  PolicyQueryDto,
  RescheduleAdvanceDto,
  UpsertAdvancePolicyDto,
} from './dto/advance-policy.dto';

import { AdvancesService } from './advances.service';
import type { AdvanceDetail } from './advances.types';

/*
 * W3 — advance policy (FR-ADV-001/003), follow-up dashboard (FR-ADV-014),
 * reschedule / defer (FR-ADV-010/011). Additive: same prefix as
 * AdvancesController, none of its routes changed.
 */
@Controller('employee-advances')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class AdvanceExtrasController {
  constructor(
    private readonly policyService: AdvancePolicyService,
    private readonly followup: AdvanceFollowupService,
    private readonly advancesService: AdvancesService,
    private readonly idempotency: IdempotencyService,
  ) {}

  /* ------------------------------ policy -------------------------- */

  @Get('policies')
  @RequirePermission('hr.advance.view', { scope: 'any' })
  policies(@CurrentDataScope() scope: DataScope): Promise<AdvancePolicy[]> {
    return this.policyService.list(scope);
  }

  @Get('policy')
  @RequirePermission('hr.advance.view', { scope: 'any' })
  policy(
    @Query() query: PolicyQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{
    policy: AdvancePolicy | null;
    effective: AdvancePolicy | null;
  }> {
    return this.policyService.get(query.branch_id, scope);
  }

  @Put('policy')
  @RequirePermission('hr.advance_policy.configure', { scope: 'any' })
  upsertPolicy(
    @Body() dto: UpsertAdvancePolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{ policy: AdvancePolicy; existing_over_limit: number }> {
    return this.policyService.upsert(dto, user.claims.sub, scope);
  }

  @Post('eligibility-check')
  @HttpCode(HttpStatus.OK)
  @SelfService('hr.advance.create', 'target')
  eligibility(
    @Body() dto: EligibilityCheckDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<EligibilityResult> {
    return this.followup.checkEligibility(
      user.claims.sub,
      dto.employee_id,
      dto.amount,
      scope,
    );
  }

  /* ------------------------------ follow-up ------------------------ */

  @Get('dashboard')
  @RequirePermission('hr.advance.view', { scope: 'any' })
  dashboard(
    @Query() query: DashboardQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AdvanceDashboard> {
    return this.followup.dashboard(query, scope);
  }

  @Get('overdue')
  @RequirePermission('hr.advance.view', { scope: 'any' })
  overdue(
    @Query() query: OverdueQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{
    items: OverdueInstallment[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.followup.overdue(query, scope);
  }

  @Get('me/summary')
  @SelfService('hr.advance.create', 'self')
  mySummary(
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<MyAdvanceSummary> {
    return this.followup.mySummary(user.claims.sub);
  }

  /* ------------------------- reschedule / defer -------------------- */

  @Get('requests/:id/plan-changes')
  @RequirePermission('hr.advance.view', { scope: 'any' })
  changes(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PlanChange[]> {
    return this.followup.listChanges(id, scope);
  }

  @Post('requests/:id/actions/reschedule')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.advance.repayment_plan.amend', { scope: 'any' })
  async reschedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RescheduleAdvanceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ): Promise<AdvanceDetail> {
    /* B16: the same key + body answers the first result again */
    return this.idempotency.run(
      key,
      `advance-reschedule:${id}`,
      user.claims.sub,
      dto,
      async () => {
        await this.followup.reschedule(id, dto, user.claims.sub, scope);

        return this.advancesService.getDetail(id, scope);
      },
    );
  }

  @Post('requests/:id/lines/:lineId/actions/defer')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.advance.installment.defer', { scope: 'any' })
  async defer(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: DeferInstallmentDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ): Promise<AdvanceDetail> {
    return this.idempotency.run(
      key,
      `advance-defer:${id}:${lineId}`,
      user.claims.sub,
      dto,
      async () => {
        await this.followup.deferLine(id, lineId, dto, user.claims.sub, scope);

        return this.advancesService.getDetail(id, scope);
      },
    );
  }
}
