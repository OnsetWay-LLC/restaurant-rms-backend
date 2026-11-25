import { Controller, Get, Query, UseGuards } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { DashboardService } from './dashboard.service';
import type {
  BranchComparisonRow,
  BranchSwitchData,
  CashVarianceKpi,
  DashboardSummary,
  LowStockKpi,
  OrdersKpi,
  PaymentMixRow,
  PendingApprovalsKpi,
  SalesKpi,
  TopItem,
} from './dashboard.types';
import { DashboardQueryDto } from './dto/dashboard.dto';

const OPS = 'dashboard.operations.view';

/* does any assignment of the caller grant the permission (allow, no deny)? */
function holds(user: AuthenticatedUserContext, code: string): boolean {
  let allow = false;

  for (const assignment of user.authorization.assignments) {
    for (const grant of assignment.permissions) {
      if (grant.code !== code) continue;

      if (grant.effect === 'deny') return false;

      allow = true;
    }
  }

  return allow;
}

/*
 * Dashboard KPIs. Branch scope: the caller sees only the branches of the
 * permission assignment; without branch_id the numbers cover every branch
 * in scope ("all branches"), with branch_id they cover that one branch
 * (403 SCOPE_OUT_OF_BOUNDS when it is outside the scope).
 */
@Controller('dashboard')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  /* data for the branch switcher */
  @Get('branches')
  @RequirePermission('dashboard.view', { scope: 'any' })
  branches(
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<BranchSwitchData> {
    return this.dashboard.branches(scope, user);
  }

  @Get('summary')
  @RequirePermission('dashboard.view', { scope: 'any' })
  summary(
    @Query() query: DashboardQueryDto,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DashboardSummary> {
    return this.dashboard.summary(
      this.dashboard.filterOf(query, scope),
      scope,
      query.limit ?? 5,
      holds(user, OPS),
    );
  }

  @Get('sales')
  @RequirePermission('dashboard.view', { scope: 'any' })
  sales(
    @Query() query: DashboardQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SalesKpi> {
    return this.dashboard.sales(this.dashboard.filterOf(query, scope), scope);
  }

  @Get('orders')
  @RequirePermission('dashboard.view', { scope: 'any' })
  orders(
    @Query() query: DashboardQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<OrdersKpi> {
    return this.dashboard.orders(this.dashboard.filterOf(query, scope), scope);
  }

  @Get('top-items')
  @RequirePermission('dashboard.view', { scope: 'any' })
  topItems(
    @Query() query: DashboardQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<TopItem[]> {
    return this.dashboard.topItems(
      this.dashboard.filterOf(query, scope),
      scope,
      query.limit ?? 10,
    );
  }

  @Get('payments-mix')
  @RequirePermission('dashboard.view', { scope: 'any' })
  paymentsMix(
    @Query() query: DashboardQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PaymentMixRow[]> {
    return this.dashboard.paymentsMix(
      this.dashboard.filterOf(query, scope),
      scope,
    );
  }

  @Get('branch-comparison')
  @RequirePermission('dashboard.view', { scope: 'any' })
  branchComparison(
    @Query() query: DashboardQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<BranchComparisonRow[]> {
    return this.dashboard.branchComparison(
      this.dashboard.filterOf(query, scope),
      scope,
    );
  }

  @Get('cash-variance')
  @RequirePermission(OPS, { scope: 'any' })
  cashVariance(
    @Query() query: DashboardQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<CashVarianceKpi> {
    return this.dashboard.cashVariance(
      this.dashboard.filterOf(query, scope),
      scope,
    );
  }

  @Get('low-stock')
  @RequirePermission(OPS, { scope: 'any' })
  lowStock(
    @Query() query: DashboardQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<LowStockKpi> {
    return this.dashboard.lowStock(
      this.dashboard.filterOf(query, scope),
      scope,
      query.limit ?? 20,
    );
  }

  @Get('pending-approvals')
  @RequirePermission(OPS, { scope: 'any' })
  pendingApprovals(
    @Query() query: DashboardQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PendingApprovalsKpi> {
    return this.dashboard.pendingApprovals(
      this.dashboard.filterOf(query, scope),
      scope,
    );
  }
}
