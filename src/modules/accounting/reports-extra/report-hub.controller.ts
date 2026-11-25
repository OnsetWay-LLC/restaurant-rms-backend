import {
  Controller,
  Get,
  NotFoundException,
  Param,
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

import { HUB_COVERAGE } from './report-hub.catalog';
import type { HubCoverageEntry } from './report-hub.catalog';
import { HubQueryDto } from './report-hub.dto';
import { ReportHubService } from './report-hub.service';
import { sendOutputFile } from './hub-send';
import { HUB_EXPORT_KEYS } from './report-hub.types';
import type { HubExportKey } from './report-hub.types';

/*
 * R2_REPORT_COVERAGE: the accounting and tax screens of the report hub.
 * The three new accounting reports and the two tax reports have a JSON
 * route and an /export route; the nine existing accounting reports keep
 * their JSON routes and get their file formats at export/:key.
 * Formats: pdf | xlsx | docx | csv | html (default xlsx), the N3 writers
 * with the letterhead. Route permission of export/:key is report.print;
 * the report's own permission and the book scope are checked by the
 * report service.
 */
@Controller('accounting/report-hub')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReportHubController {
  constructor(private readonly hub: ReportHubService) {}

  private async json(
    key: HubExportKey,
    query: HubQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<unknown> {
    const run = await this.hub.run(key, query, user);

    return run.data;
  }

  private async file(
    key: HubExportKey,
    query: HubQueryDto,
    user: AuthenticatedUserContext,
    res: Response,
  ): Promise<void> {
    const run = await this.hub.run(key, query, user);
    const file = await this.hub.render(
      run,
      query.format ?? 'xlsx',
      query,
      user,
    );

    sendOutputFile(res, file);
  }

  /* what the hub covers: every screen, its route and its status */
  @Get('coverage')
  @RequirePermission('report.print', { scope: 'any' })
  coverage(): HubCoverageEntry[] {
    return HUB_COVERAGE;
  }

  /* ------------------------------ new reports ------------------------------ */

  @Get('trial-balance-by-level')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  trialBalanceByLevel(
    @Query() query: HubQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<unknown> {
    return this.json('trial_balance_levels', query, user);
  }

  @Get('trial-balance-by-level/export')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  trialBalanceByLevelExport(
    @Query() query: HubQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res() res: Response,
  ): Promise<void> {
    return this.file('trial_balance_levels', query, user, res);
  }

  @Get('year-over-year')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  yearOverYear(
    @Query() query: HubQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<unknown> {
    return this.json('year_over_year', query, user);
  }

  @Get('year-over-year/export')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  yearOverYearExport(
    @Query() query: HubQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res() res: Response,
  ): Promise<void> {
    return this.file('year_over_year', query, user, res);
  }

  @Get('post-closing-trial-balance')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  postClosing(
    @Query() query: HubQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<unknown> {
    return this.json('post_closing_trial_balance', query, user);
  }

  @Get('post-closing-trial-balance/export')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  postClosingExport(
    @Query() query: HubQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res() res: Response,
  ): Promise<void> {
    return this.file('post_closing_trial_balance', query, user, res);
  }

  /* --------------------------------- tax ---------------------------------- */

  @Get('tax/sales-tax')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  salesTax(
    @Query() query: HubQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<unknown> {
    return this.json('sales_tax', query, user);
  }

  @Get('tax/sales-tax/export')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  salesTaxExport(
    @Query() query: HubQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res() res: Response,
  ): Promise<void> {
    return this.file('sales_tax', query, user, res);
  }

  @Get('tax/declaration-summary')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  declarationSummary(
    @Query() query: HubQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<unknown> {
    return this.json('declaration_summary', query, user);
  }

  @Get('tax/declaration-summary/export')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  declarationSummaryExport(
    @Query() query: HubQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res() res: Response,
  ): Promise<void> {
    return this.file('declaration_summary', query, user, res);
  }

  /* --------------- file formats of any hub report (new or existing) -------- */

  @Get('export/:key')
  @RequirePermission('report.print', { scope: 'any' })
  exportAny(
    @Param('key') key: string,
    @Query() query: HubQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res() res: Response,
  ): Promise<void> {
    if (!(HUB_EXPORT_KEYS as readonly string[]).includes(key)) {
      throw new NotFoundException({
        code: 'REPORT_NOT_FOUND',
        message: `There is no hub report '${key}'.`,
        keys: HUB_EXPORT_KEYS,
      });
    }

    return this.file(key as HubExportKey, query, user, res);
  }
}
