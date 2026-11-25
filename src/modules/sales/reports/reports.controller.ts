import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import {
  CSV_CONTENT_TYPE,
  sendFile,
  XLSX_CONTENT_TYPE,
} from '../../system-tools/common/send-file';
import { setPageHeaders } from '../common/sal-paging';

import { AgingService } from './aging.service';
import { AnalyticsService } from './analytics.service';
import {
  AgingQueryDto,
  AnalyticsQueryDto,
  SendStatementDto,
  StatementExportQueryDto,
  StatementQueryDto,
} from './reports.dto';
import { StatementsService } from './statements.service';

/* FR-SAL-003 / 008 / 009 — statements, aging and customer analytics */
@Controller('sales')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SalesReportsController {
  constructor(
    private readonly statements: StatementsService,
    private readonly aging: AgingService,
    private readonly analytics: AnalyticsService,
  ) {}

  @Get('customers/:id/statement')
  @RequirePermission('sal.statement.view', { scope: 'any' })
  statement(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: StatementQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.statements.statement(id, query, scope);
  }

  @Get('customers/:id/statement/export')
  @RequirePermission('sal.statement.export', { scope: 'any' })
  async exportStatement(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: StatementExportQueryDto,
    @CurrentDataScope() scope: DataScope,
    @Res() res: Response,
  ): Promise<void> {
    const statement = await this.statements.statement(id, query, scope);
    const xlsx = query.format === 'xlsx';
    const stem = `statement-${statement.customer.customer_no}-${statement.date_to}`;

    sendFile(res, {
      filename: `${stem}.${xlsx ? 'xlsx' : 'csv'}`,
      contentType: xlsx ? XLSX_CONTENT_TYPE : CSV_CONTENT_TYPE,
      data: xlsx
        ? this.statements.toXlsx(statement)
        : Buffer.from(this.statements.toCsv(statement), 'utf8'),
    });
  }

  @Post('customers/:id/statement/send')
  @RequirePermission('sal.statement.export', { scope: 'any' })
  sendStatement(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendStatementDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.statements.send(id, dto, user, scope);
  }

  @Get('reports/aging')
  @RequirePermission('sal.aging.view', { scope: 'any' })
  async agingReport(
    @Query() query: AgingQueryDto,
    @CurrentDataScope() scope: DataScope,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.aging.report(query, scope);

    setPageHeaders(res, result);

    return result;
  }

  @Get('reports/customer-analytics')
  @RequirePermission('sal.report.view', { scope: 'any' })
  customerAnalytics(
    @Query() query: AnalyticsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.analytics.report(query, scope);
  }
}
