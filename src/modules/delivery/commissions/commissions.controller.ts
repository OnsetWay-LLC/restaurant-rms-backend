import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  CreateCommissionRuleDto,
  CreateFeePolicyDto,
  ListFeePoliciesQueryDto,
  ListRulesQueryDto,
  SimulateCommissionDto,
  UpdateCommissionRuleDto,
  UpdateFeePolicyDto,
} from './dto/commission.dto';
import { CommissionsService } from './commissions.service';
import type {
  CommissionRuleView,
  CommissionSimulation,
  FeePolicy,
} from './commissions.types';

/*
 * FR-DLV-010 / 011 — commission rules and fee-bearing policies of a
 * delivery company (head office), plus the simulator.
 */
@Controller('delivery')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CommissionsController {
  constructor(private readonly service: CommissionsService) {}

  /* ------------------------------ rules ----------------------------- */

  @Get('providers/:id/commission-rules')
  @RequirePermission('delivery.commission.view', { scope: 'any' })
  rules(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListRulesQueryDto,
  ): Promise<CommissionRuleView[]> {
    return this.service.rules(id, query);
  }

  @Post('providers/:id/commission-rules')
  @RequirePermission('delivery.commission.manage', { scope: 'tenant' })
  createRule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateCommissionRuleDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CommissionRuleView> {
    return this.service.createRule(id, dto, user.claims.sub);
  }

  @Patch('commission-rules/:ruleId')
  @RequirePermission('delivery.commission.manage', { scope: 'tenant' })
  updateRule(
    @Param('ruleId', ParseUUIDPipe) ruleId: string,
    @Body() dto: UpdateCommissionRuleDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CommissionRuleView> {
    return this.service.updateRule(ruleId, dto, user.claims.sub);
  }

  @Delete('commission-rules/:ruleId')
  @RequirePermission('delivery.commission.manage', { scope: 'tenant' })
  removeRule(
    @Param('ruleId', ParseUUIDPipe) ruleId: string,
  ): Promise<{ deleted: true }> {
    return this.service.removeRule(ruleId);
  }

  /* ------------------------------ fee policies ---------------------- */

  @Get('providers/:id/fee-policies')
  @RequirePermission('delivery.fee_policy.view', { scope: 'any' })
  policies(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListFeePoliciesQueryDto,
  ): Promise<FeePolicy[]> {
    return this.service.policies(id, query);
  }

  @Post('providers/:id/fee-policies')
  @RequirePermission('delivery.fee_policy.manage', { scope: 'tenant' })
  createPolicy(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateFeePolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<FeePolicy> {
    return this.service.createPolicy(id, dto, user.claims.sub);
  }

  @Patch('fee-policies/:policyId')
  @RequirePermission('delivery.fee_policy.manage', { scope: 'tenant' })
  updatePolicy(
    @Param('policyId', ParseUUIDPipe) policyId: string,
    @Body() dto: UpdateFeePolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<FeePolicy> {
    return this.service.updatePolicy(policyId, dto, user.claims.sub);
  }

  @Delete('fee-policies/:policyId')
  @RequirePermission('delivery.fee_policy.manage', { scope: 'tenant' })
  removePolicy(
    @Param('policyId', ParseUUIDPipe) policyId: string,
  ): Promise<{ deleted: true }> {
    return this.service.removePolicy(policyId);
  }

  /* ------------------------------ simulator ------------------------- */

  @Post('providers/:id/commission/simulate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('delivery.commission.view', { scope: 'any' })
  simulate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SimulateCommissionDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<CommissionSimulation> {
    return this.service.simulate(id, dto, scope);
  }
}
