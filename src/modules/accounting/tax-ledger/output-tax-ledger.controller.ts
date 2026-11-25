import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { OutputTaxLedgerQueryDto } from './dto/output-tax-ledger-query.dto';
import { OutputTaxLedgerService } from './output-tax-ledger.service';
import type { OutputTaxLedgerView } from './output-tax-ledger.types';

/*
 * The OUTPUT (sales) tax ledger: the counterpart of the purchase input
 * tax ledger. Read with the trial-balance permission; the book is
 * checked in the service. INTERNAL report, not an official filing.
 */
@Controller('accounting')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class OutputTaxLedgerController {
  constructor(private readonly service: OutputTaxLedgerService) {}

  @Get('tax-ledger/output')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  async output(
    @Query() query: OutputTaxLedgerQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<OutputTaxLedgerView | string> {
    if (query.format !== 'csv') {
      return this.service.report(query, currentUser);
    }

    const file = await this.service.exportCsv(query, currentUser);

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${file.filename}"`,
    );
    res.setHeader('X-Export-Rows', String(file.rows));
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Disposition, X-Export-Rows',
    );

    return file.csv;
  }
}
