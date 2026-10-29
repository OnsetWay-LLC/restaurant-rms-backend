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
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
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
