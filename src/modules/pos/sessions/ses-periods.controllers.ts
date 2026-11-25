import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { PosIdempotencyService } from '../common/pos-idempotency.service';

import {
  ClosePeriodDto,
  CreatePeriodDto,
  CreateSettlementDto,
  ListLockedExceptionsQueryDto,
  ListPeriodsQueryDto,
  ListSettlementsQueryDto,
  MatchSettlementDto,
  ReopenPeriodDto,
  ResolveLockedExceptionDto,
  SetSettledDto,
} from './dto/ses-period.dto';
import { SesPeriodsService } from './ses-periods.service';
import type {
  LockedExceptionRow,
  PeriodRow,
  UnclosedDayRow,
} from './ses-periods.service';
import { SesSettlementsService } from './ses-settlements.service';
import type {
  SettlementBatchRow,
  SettlementDetail,
} from './ses-settlements.service';

/* FR-SES-011 / 013 — operating periods: /work-periods/periods */
@Controller('work-periods/periods')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SesPeriodsController {
  constructor(
    private readonly periods: SesPeriodsService,
    private readonly idempotency: PosIdempotencyService,
  ) {}

  @Get()
  @RequirePermission('ses.period.view', { scope: 'any' })
  list(
    @Query() query: ListPeriodsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{ items: PeriodRow[] }> {
    return this.periods.list(query, scope);
  }

  @Post()
  @RequirePermission('ses.period.update', { scope: 'any' })
  create(
    @Body() dto: CreatePeriodDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PeriodRow> {
    return this.periods.create(dto, user, scope);
  }

  @Get(':id')
  @RequirePermission('ses.period.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<PeriodRow> {
    return this.periods.get(id, scope);
  }

  @Get(':id/readiness')
  @RequirePermission('ses.period.view', { scope: 'any' })
  readiness(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{
    period: PeriodRow;
    ready: boolean;
    unclosed_days: UnclosedDayRow[];
    unresolved_variances: number;
    period_ended: boolean;
  }> {
    return this.periods.readiness(id, scope);
  }

  @Post(':id/actions/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ses.period.update', { scope: 'any' })
  close(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ClosePeriodDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ): Promise<PeriodRow> {
    return this.idempotency.run(
      key,
      'ses.period.close',
      user.claims.sub,
      { id, ...dto },
      () => this.periods.close(id, dto, user, scope),
    );
  }

  @Post(':id/actions/reopen')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ses.period.approve', { scope: 'any' })
  reopen(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReopenPeriodDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ): Promise<PeriodRow & { warnings: string[] }> {
    return this.idempotency.run(
      key,
      'ses.period.reopen',
      user.claims.sub,
      { id, ...dto },
      () => this.periods.reopen(id, dto, user, scope),
    );
  }
}

/* FR-SES-012 — memos of offline writes refused by a closed period. */
@Controller('work-periods/locked-exceptions')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SesLockedExceptionsController {
  constructor(private readonly periods: SesPeriodsService) {}

  @Get()
  @RequirePermission('ses.period.view', { scope: 'any' })
  list(
    @Query() query: ListLockedExceptionsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{ items: LockedExceptionRow[] }> {
    return this.periods.listExceptions(query, scope);
  }

  @Post(':id/actions/resolve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ses.period.update', { scope: 'any' })
  resolve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResolveLockedExceptionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<LockedExceptionRow> {
    return this.periods.resolveException(id, dto, user, scope);
  }
}

/* FR-SES-014 — e-payment settlement reconciliation. */
@Controller('work-periods/settlements')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SesSettlementsController {
  constructor(
    private readonly settlements: SesSettlementsService,
    private readonly idempotency: PosIdempotencyService,
  ) {}

  @Get()
  @RequirePermission('ses.settlement.view', { scope: 'any' })
  list(
    @Query() query: ListSettlementsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{
    items: SettlementBatchRow[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.settlements.list(query, scope);
  }

  @Post()
  @RequirePermission('ses.settlement.update', { scope: 'any' })
  create(
    @Body() dto: CreateSettlementDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ): Promise<SettlementDetail> {
    return this.idempotency.run(
      key,
      'ses.settlement.create',
      user.claims.sub,
      dto,
      () => this.settlements.create(dto, user, scope),
    );
  }

  @Get(':id')
  @RequirePermission('ses.settlement.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SettlementDetail> {
    return this.settlements.getDetail(id, scope);
  }

  @Post(':id/actions/set-settled')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ses.settlement.update', { scope: 'any' })
  setSettled(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetSettledDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SettlementDetail> {
    return this.settlements.setSettled(id, dto, user, scope);
  }

  @Post(':id/actions/match')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ses.settlement.update', { scope: 'any' })
  match(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MatchSettlementDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<SettlementDetail> {
    return this.settlements.match(id, dto, user, scope);
  }
}
