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

import {
  DiffQueryDto,
  ListLocksQueryDto,
  LockCheckQueryDto,
  ReconciliationQueryDto,
  ReleaseLockDto,
  TaxCalendarQueryDto,
} from './dto/tax-filing.dto';
import { TaxFilingService } from './tax-filing.service';
import type {
  CalendarView,
  ChainItem,
  DiffView,
  ReconciliationView,
} from './tax-filing.service';
import type { EventRow, LockRow } from './tax-engine.repository';

/* filing helpers: due-date calendar, audit trail, amendment chain, period locks, reconciliation */
@Controller('accounting')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TaxFilingController {
  constructor(private readonly service: TaxFilingService) {}

  @Get('tax-filing/calendar')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  calendar(
    @Query() query: TaxCalendarQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CalendarView> {
    return this.service.calendar(query, user);
  }

  @Get('tax-filing/reconciliation')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  reconciliation(
    @Query() query: ReconciliationQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ReconciliationView> {
    return this.service.reconciliation(query, user);
  }

  @Get('tax-filing/locks')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  locks(
    @Query() query: ListLocksQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ items: LockRow[]; enforced: boolean }> {
    return this.service.listLocks(query, user);
  }

  @Get('tax-filing/locks/check')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  lockCheck(
    @Query() query: LockCheckQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ locked: boolean; locks: LockRow[] }> {
    return this.service.lockCheck(query, user);
  }

  @Post('tax-filing/locks/:id/actions/release')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('acc.tax-lock.release', { scope: 'any' })
  releaseLock(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReleaseLockDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ released: true }> {
    return this.service.releaseLock(id, dto.reason, user);
  }

  @Get('tax-returns/:id/events')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  events(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ items: EventRow[] }> {
    return this.service.events(id, user);
  }

  @Get('tax-returns/:id/chain')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  chain(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ items: ChainItem[] }> {
    return this.service.chain(id, user);
  }

  @Get('tax-returns/:id/diff')
  @RequirePermission('acc.trial-balance.view', { scope: 'any' })
  diff(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: DiffQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<DiffView> {
    return this.service.diff(id, query.against, user);
  }
}
