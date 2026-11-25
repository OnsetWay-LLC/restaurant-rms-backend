import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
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
  ApproveVarianceDto,
  BlindCountDto,
  CashMovementDto,
  ListCashSessionsQueryDto,
  ListShiftsQueryDto,
  OpenCashSessionDto,
  OpenShiftDto,
  PolicyQueryDto,
  RejectMovementDto,
  SetSesPolicyDto,
} from './dto/ses.dto';
import { SesCashService } from './ses-cash.service';
import { SesPolicyService } from './ses-policy.service';
import { SesShiftsService } from './ses-shifts.service';

/* branch thresholds: GET /work-periods/policy */
@Controller('work-periods/policy')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class SesPolicyController {
  constructor(private readonly policy: SesPolicyService) {}

  @Get()
  @RequirePermission('ses.shift.view', { scope: 'any' })
  get(@Query() query: PolicyQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.policy.get(query.branch_id, scope);
  }

  @Put()
  @RequirePermission('ses.policy.manage', {
    scope: 'branch',
    branchKey: 'branch_id',
    branchSource: 'body',
  })
  set(
    @Body() dto: SetSesPolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.policy.set(dto, user);
  }
}

/* FR-SES-002..006 */
@Controller('work-periods/cash-sessions')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CashSessionsController {
  constructor(
    private readonly cash: SesCashService,
    private readonly idempotency: PosIdempotencyService,
  ) {}

  @Get()
  @RequirePermission('ses.session.view', { scope: 'any' })
  list(
    @Query() query: ListCashSessionsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.cash.list(query, scope);
  }

  @Get(':sessionId')
  @RequirePermission('ses.session.view', { scope: 'any' })
  get(
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @CurrentDataScope() scope: DataScope,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.cash.get(sessionId, scope, user);
  }

  @Post(':sessionId/cash-movements')
  @RequirePermission('ses.cash-movement.create', { scope: 'any' })
  addMovement(
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Body() dto: CashMovementDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotency.run(
      key,
      `ses.movement:${sessionId}`,
      user.claims.sub,
      dto,
      () => this.cash.addMovement(sessionId, dto, user, scope),
    );
  }

  @Post(':sessionId/counts')
  @RequirePermission('ses.count.create', { scope: 'any' })
  submitCount(
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Body() dto: BlindCountDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotency.run(
      key,
      `ses.count:${sessionId}`,
      user.claims.sub,
      dto,
      () => this.cash.submitCount(sessionId, dto, user, scope),
    );
  }

  @Get(':sessionId/variance')
  @RequirePermission('ses.session.view', { scope: 'any' })
  variance(
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.cash.getVariance(sessionId, scope);
  }

  @Post(':sessionId/variance/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ses.variance.approve', { scope: 'any' })
  approveVariance(
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Body() dto: ApproveVarianceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotency.run(
      key,
      `ses.variance:${sessionId}`,
      user.claims.sub,
      dto,
      () => this.cash.approveVariance(sessionId, dto, user, scope),
    );
  }
}

/* FR-SES-004: deciding a pending cash-out */
@Controller('work-periods/cash-movements')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class CashMovementsController {
  constructor(private readonly cash: SesCashService) {}

  @Post(':id/actions/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ses.cash-movement.approve', { scope: 'any' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.cash.decideMovement(id, true, null, user, scope);
  }

  @Post(':id/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ses.cash-movement.approve', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectMovementDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.cash.decideMovement(id, false, dto.reason.trim(), user, scope);
  }
}

/* FR-SES-001, 002, 007, 008, 009 — keep this controller LAST (":id" routes) */
@Controller('work-periods')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ShiftsController {
  constructor(
    private readonly shifts: SesShiftsService,
    private readonly cash: SesCashService,
    private readonly idempotency: PosIdempotencyService,
  ) {}

  @Post()
  @RequirePermission('ses.shift.create', { scope: 'any' })
  open(
    @Body() dto: OpenShiftDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Ip() ip: string,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotency.run(
      key,
      'ses.shift.open',
      user.claims.sub,
      dto,
      () => this.shifts.open(dto, user, scope, ip || null),
    );
  }

  @Get()
  @RequirePermission('ses.shift.view', { scope: 'any' })
  list(
    @Query() query: ListShiftsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shifts.list(query, scope);
  }

  @Get(':shiftId')
  @RequirePermission('ses.shift.view', { scope: 'any' })
  get(
    @Param('shiftId', ParseUUIDPipe) shiftId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shifts.get(shiftId, scope);
  }

  @Post(':shiftId/cash-sessions')
  @RequirePermission('ses.session.create', { scope: 'any' })
  openSession(
    @Param('shiftId', ParseUUIDPipe) shiftId: string,
    @Body() dto: OpenCashSessionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotency.run(
      key,
      `ses.session.open:${shiftId}`,
      user.claims.sub,
      dto,
      () => this.cash.openSession(shiftId, dto, user, scope),
    );
  }

  @Post(':shiftId/actions/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('ses.shift.update', { scope: 'any' })
  close(
    @Param('shiftId', ParseUUIDPipe) shiftId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotency.run(
      key,
      `ses.shift.close:${shiftId}`,
      user.claims.sub,
      null,
      () => this.shifts.close(shiftId, user, scope),
    );
  }

  @Get(':shiftId/reports/x')
  @RequirePermission('ses.report.view', { scope: 'any' })
  xReport(
    @Param('shiftId', ParseUUIDPipe) shiftId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shifts.xReport(shiftId, scope);
  }

  @Get(':shiftId/reports/z')
  @RequirePermission('ses.report.view', { scope: 'any' })
  zReport(
    @Param('shiftId', ParseUUIDPipe) shiftId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shifts.zReport(shiftId, scope);
  }

  /* B15: self-contained RTL page, print it or save it as PDF */
  @Get(':shiftId/reports/z/print')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @RequirePermission('ses.report.view', { scope: 'any' })
  zReportPrint(
    @Param('shiftId', ParseUUIDPipe) shiftId: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<string> {
    return this.shifts.zReportHtml(shiftId, scope);
  }
}
