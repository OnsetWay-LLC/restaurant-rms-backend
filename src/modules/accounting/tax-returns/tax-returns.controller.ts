import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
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

import { RecordPaymentDto } from '../tax-engine/dto/tax-filing.dto';

import {
  ExportTaxReturnQueryDto,
  ListTaxReturnsQueryDto,
  RecordFilingDto,
  SaveTaxReturnDraftDto,
  SetInputReviewsDto,
  TaxInputPendingQueryDto,
  TaxReturnQueryDto,
} from './dto/tax-return.dto';
import type { TaxReturnRow } from './tax-return.types';
import { TaxReturnsService } from './tax-returns.service';
import type { TaxReturnDetail } from './tax-returns.service';

/*
 * The INTERNAL tax return (forms JO_GST / JO_SPECIAL). Read with the
 * trial-balance permission, prepared with acc.period.update, approved
 * with acc.period.approve. Not an official filing.
 */
@Controller('accounting')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TaxReturnsController {
  constructor(private readonly service: TaxReturnsService) {}

  @Get('tax-returns/preview')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  preview(
    @Query() query: TaxReturnQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    return this.service.preview(query, currentUser);
  }

  @Get('tax-returns')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  list(
    @Query() query: ListTaxReturnsQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<TaxReturnRow[]> {
    return this.service.list(query, currentUser);
  }

  @Put('tax-returns/draft')
  @RequirePermission('acc.period.update', { scope: 'any' })
  saveDraft(
    @Body() dto: SaveTaxReturnDraftDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    return this.service.saveDraft(dto, currentUser);
  }

  /* CSV of the boxes with their sources, the rates behind the sales boxes and the output ledger totals */
  @Get('tax-returns/:id/export')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  async exportCsv(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() _query: ExportTaxReturnQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const file = await this.service.exportCsv(id, currentUser);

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

  @Get('tax-returns/:id')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    return this.service.get(id, currentUser);
  }

  @Post('tax-returns/:id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.period.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    return this.service.approve(id, currentUser);
  }

  @Post('tax-returns/:id/actions/amend')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('acc.period.update', { scope: 'any' })
  amend(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    return this.service.amend(id, currentUser);
  }

  @Post('tax-returns/:id/actions/record-filing')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.period.update', { scope: 'any' })
  recordFiling(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecordFilingDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    return this.service.recordFiling(id, dto.reference, currentUser);
  }

  /* T2: a payment to the authority, typed in by hand */
  @Post('tax-returns/:id/actions/record-payment')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.period.update', { scope: 'any' })
  recordPayment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecordPaymentDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    return this.service.recordPayment(id, dto, currentUser);
  }

  /* T2: a draft moves to the template version that is active now */
  @Post('tax-returns/:id/actions/refresh-template')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.period.update', { scope: 'any' })
  refreshTemplate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    return this.service.refreshTemplate(id, currentUser);
  }

  @Put('tax-input-reviews')
  @RequirePermission('acc.period.update', { scope: 'any' })
  setReviews(
    @Body() dto: SetInputReviewsDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<{ updated: number }> {
    return this.service.setReviews(dto, currentUser);
  }

  @Get('tax-input-reviews/pending')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  pending(
    @Query() query: TaxInputPendingQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<unknown> {
    return this.service.pendingReviews(query, currentUser);
  }
}
