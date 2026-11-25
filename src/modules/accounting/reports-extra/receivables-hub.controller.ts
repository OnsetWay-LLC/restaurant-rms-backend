import { Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { sendOutputFile } from './hub-send';
import { ReceivablesHubService } from './receivables-hub.service';
import type {
  RawQuery,
  ReceivablesListItem,
  ReceivablesRun,
} from './receivables-hub.service';

/*
 * R2_REPORT_COVERAGE: the receivables reports of the report hub.
 * Route permission report.print; the permission of each report (sal.*)
 * and the branch scope are enforced by the catalog definition.
 */
@Controller('sales/report-hub')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ReceivablesHubController {
  constructor(private readonly service: ReceivablesHubService) {}

  @Get()
  @RequirePermission('report.print', { scope: 'any' })
  list(
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ReceivablesListItem[]> {
    return this.service.list(user);
  }

  /* JSON: { code, doc: { title, filters, columns, rows, totals, note } } */
  @Get(':slug')
  @RequirePermission('report.print', { scope: 'any' })
  run(
    @Param('slug') slug: string,
    @Query() query: RawQuery,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ReceivablesRun> {
    return this.service.run(slug, query, user);
  }

  @Get(':slug/export')
  @RequirePermission('report.print', { scope: 'any' })
  async exportReport(
    @Param('slug') slug: string,
    @Query() query: RawQuery,
    @CurrentUser() user: AuthenticatedUserContext,
    @Res() res: Response,
  ): Promise<void> {
    const format = this.service.parseFormat(query);
    const run = await this.service.run(slug, query, user);
    const file = await this.service.render(run, format, query, user);

    sendOutputFile(res, file);
  }
}
