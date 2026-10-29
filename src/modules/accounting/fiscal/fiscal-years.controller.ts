import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  ListYearClosesQueryDto,
  OpeningBalancesQueryDto,
  RequestYearCloseDto,
  YearCloseChecklistQueryDto,
  YearCloseReasonDto,
} from './dto/fiscal-year.dto';

import { YearCloseService } from './year-close.service';
import type {
  OpeningBalancesView,
  YearCloseChecklist,
  YearCloseDetail,
} from './year-close.service';
import type { FiscalYearCloseRow } from './fiscal.types';

/*
 * FR-ACC-025 — closing a fiscal year (request → approval) and
 * reopening it (request → approval). The service checks the book of
 * every request against the user's role, so the guard only needs the
 * permission anywhere.
 */
@Controller('accounting')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class FiscalYearsController {
  constructor(private readonly yearCloseService: YearCloseService) {}

  @Get('fiscal-years/:year/close-checklist')
  @RequirePermission('acc.period.view', { scope: 'any' })
  checklist(
    @Param('year', ParseIntPipe) year: number,
    @Query() query: YearCloseChecklistQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<YearCloseChecklist> {
    return this.yearCloseService.checklist(
      year,
      query.book_branch_id,
      currentUser,
    );
  }

  @Post('fiscal-years/:year/close-requests')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('acc.period.update', { scope: 'any' })
  requestClose(
    @Param('year', ParseIntPipe) year: number,
    @Body() dto: RequestYearCloseDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    return this.yearCloseService.requestClose(year, dto, currentUser);
  }

  @Get('fiscal-year-closes')
  @RequirePermission('acc.period.view', { scope: 'any' })
  list(
    @Query() query: ListYearClosesQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<FiscalYearCloseRow[]> {
    return this.yearCloseService.list(query, currentUser);
  }

  @Get('fiscal-year-closes/:id')
  @RequirePermission('acc.period.view', { scope: 'any' })
  detail(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    return this.yearCloseService.getDetail(id, currentUser);
  }

  @Post('fiscal-year-closes/:id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.period.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    return this.yearCloseService.approveClose(id, currentUser);
  }

  @Post('fiscal-year-closes/:id/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.period.approve', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: YearCloseReasonDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    return this.yearCloseService.rejectRequest(id, dto.reason, currentUser);
  }

  @Post('fiscal-year-closes/:id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.period.update', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    return this.yearCloseService.cancelRequest(id, currentUser);
  }

  @Post('fiscal-year-closes/:id/actions/request-reopen')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.period.update', { scope: 'any' })
  requestReopen(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: YearCloseReasonDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    return this.yearCloseService.requestReopen(id, dto.reason, currentUser);
  }

  @Post('fiscal-year-closes/:id/actions/approve-reopen')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.period.approve', { scope: 'any' })
  approveReopen(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    return this.yearCloseService.approveReopen(id, currentUser);
  }

  @Post('fiscal-year-closes/:id/actions/reject-reopen')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.period.approve', { scope: 'any' })
  rejectReopen(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: YearCloseReasonDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<YearCloseDetail> {
    return this.yearCloseService.rejectReopen(id, dto.reason, currentUser);
  }

  @Get('opening-balances')
  @RequirePermission('acc.period.view', { scope: 'any' })
  openingBalances(
    @Query() query: OpeningBalancesQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<OpeningBalancesView> {
    return this.yearCloseService.openingBalances(query, currentUser);
  }
}
