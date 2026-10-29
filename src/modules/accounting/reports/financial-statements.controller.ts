import { Controller, Get, Query, UseGuards } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  BalanceSheetQueryDto,
  IncomeStatementQueryDto,
  PeriodReportQueryDto,
} from './dto/financial-statements-query.dto';

import { FinancialStatementsService } from './financial-statements.service';

import type {
  BalanceSheetView,
  CashFlowView,
  EquityChangesView,
  IncomeStatementView,
  TaxReturnView,
} from './financial-statements.types';

/*
 * Checklist item #6 — the standard financial statements and the VAT
 * return, per book (ACC-ENT). Same permission as the trial balance; the
 * book is checked in the service.
 */
@Controller('accounting/reports')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class FinancialStatementsController {
  constructor(private readonly statements: FinancialStatementsService) {}

  @Get('income-statement')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  getIncomeStatement(
    @Query() query: IncomeStatementQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<IncomeStatementView> {
    return this.statements.getIncomeStatement(query, currentUser);
  }

  @Get('balance-sheet')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  getBalanceSheet(
    @Query() query: BalanceSheetQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<BalanceSheetView> {
    return this.statements.getBalanceSheet(query, currentUser);
  }

  @Get('equity-changes')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  getEquityChanges(
    @Query() query: PeriodReportQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<EquityChangesView> {
    return this.statements.getEquityChanges(query, currentUser);
  }

  @Get('cash-flow')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  getCashFlow(
    @Query() query: PeriodReportQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<CashFlowView> {
    return this.statements.getCashFlow(query, currentUser);
  }

  @Get('tax-return')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  getTaxReturn(
    @Query() query: PeriodReportQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<TaxReturnView> {
    return this.statements.getTaxReturn(query, currentUser);
  }
}
