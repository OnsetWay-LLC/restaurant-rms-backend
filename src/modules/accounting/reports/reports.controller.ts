import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';

import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { GeneralLedgerQueryDto } from './dto/general-ledger-query.dto';
import { TrialBalanceQueryDto } from './dto/trial-balance-query.dto';

import { ReportsService } from './reports.service';

import type { GeneralLedgerView, TrialBalanceView } from './reports.types';

/*
 * FR-ACC-011 / 012 — accounting reports. Team lead decision: shown at
 * the parent only, including the per-branch views (branch_id filter).
 */
@Controller('accounting')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReportsController {
  constructor(private readonly reportsService: ReportsService) {}

  @Get('general-ledger/:accountId')
  @RequirePermission('acc.general-ledger.view', { scope: 'tenant' })
  getGeneralLedger(
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Query() query: GeneralLedgerQueryDto,
  ): Promise<GeneralLedgerView> {
    return this.reportsService.getGeneralLedger(accountId, query);
  }

  @Get('trial-balance')
  @RequirePermission('acc.trial-balance.view', { scope: 'tenant' })
  getTrialBalance(
    @Query() query: TrialBalanceQueryDto,
  ): Promise<TrialBalanceView> {
    return this.reportsService.getTrialBalance(query);
  }
}
