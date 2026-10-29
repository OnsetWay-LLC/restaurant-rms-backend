import {
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { ConsolidatedQueryDto } from './dto/consolidated-query.dto';
import { GeneralLedgerQueryDto } from './dto/general-ledger-query.dto';
import { LedgerOverviewQueryDto } from './dto/ledger-overview-query.dto';
import { TrialBalanceQueryDto } from './dto/trial-balance-query.dto';

import { ReportsService } from './reports.service';

import type {
  ConsolidatedView,
  GeneralLedgerView,
  LedgerOverviewView,
  TrialBalanceView,
} from './reports.types';

/*
 * FR-ACC-011 / 012 — accounting reports per book (ACC-ENT); the
 * book is checked in the service.
 */
@Controller('accounting')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReportsController {
  constructor(private readonly reportsService: ReportsService) {}

  /*
   * Level 1 of the ledger screen: all the accounts of a book. Level 2 is
   * general-ledger/:accountId (the movements of one account).
   */
  @Get('general-ledger')
  @RequirePermission('acc.general-ledger.view', { scope: 'any' })
  getLedgerOverview(
    @Query() query: LedgerOverviewQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<LedgerOverviewView> {
    return this.reportsService.getLedgerOverview(query, currentUser);
  }

  /*
   * CSV of the overview: every account that matches the filters (not a
   * page). Declared before :accountId so "export" is not read as an id.
   */
  @Get('general-ledger/export')
  @RequirePermission('acc.general-ledger.view', { scope: 'any' })
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async exportLedgerOverview(
    @Query() query: LedgerOverviewQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const file = await this.reportsService.exportLedgerOverview(
      query,
      currentUser,
    );

    this.setCsvHeaders(res, file);

    return file.csv;
  }

  /* CSV of one account: every movement that matches the filters */
  @Get('general-ledger/:accountId/export')
  @RequirePermission('acc.general-ledger.view', { scope: 'any' })
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async exportGeneralLedger(
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Query() query: GeneralLedgerQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const file = await this.reportsService.exportGeneralLedger(
      accountId,
      query,
      currentUser,
    );

    this.setCsvHeaders(res, file);

    return file.csv;
  }

  private setCsvHeaders(
    res: Response,
    file: { filename: string; rows: number },
  ): void {
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${file.filename}"`,
    );
    res.setHeader('X-Export-Rows', String(file.rows));
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Disposition, X-Export-Rows',
    );
  }

  @Get('general-ledger/:accountId')
  @RequirePermission('acc.general-ledger.view', { scope: 'any' })
  getGeneralLedger(
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Query() query: GeneralLedgerQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<GeneralLedgerView> {
    return this.reportsService.getGeneralLedger(accountId, query, currentUser);
  }

  @Get('trial-balance')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  getTrialBalance(
    @Query() query: TrialBalanceQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<TrialBalanceView> {
    return this.reportsService.getTrialBalance(query, currentUser);
  }

  /*
   * ACC-ENT — the group view (CFO and the mother's accountant).
   */
  @Get('reports/consolidated')
  @RequirePermission('acc.coa-consolidated.view', { scope: 'tenant' })
  getConsolidated(
    @Query() query: ConsolidatedQueryDto,
  ): Promise<ConsolidatedView> {
    return this.reportsService.getConsolidated(query);
  }
}
