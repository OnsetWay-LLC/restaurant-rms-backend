import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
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

import { ListPeriodsQueryDto } from './dto/list-periods-query.dto';
import { ReopenPeriodDto } from './dto/reopen-period.dto';

import { FiscalService } from './fiscal.service';

import type { AccPeriodView, FiscalYearView } from './fiscal.types';

/*
 * FR-ACC-025 — fiscal periods (parent only).
 */
@Controller('accounting/periods')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PeriodsController {
  constructor(private readonly fiscalService: FiscalService) {}

  @Get()
  @RequirePermission('acc.period.view', { scope: 'tenant' })
  listPeriods(@Query() query: ListPeriodsQueryDto): Promise<FiscalYearView> {
    return this.fiscalService.listPeriods(query);
  }

  @Post(':id/actions/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.period.update', { scope: 'tenant' })
  closePeriod(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<AccPeriodView> {
    return this.fiscalService.closePeriod(id, currentUser.claims.sub);
  }

  @Post(':id/actions/reopen')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.period.approve', { scope: 'tenant' })
  reopenPeriod(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReopenPeriodDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<AccPeriodView> {
    return this.fiscalService.reopenPeriod(id, dto, currentUser.claims.sub);
  }
}
