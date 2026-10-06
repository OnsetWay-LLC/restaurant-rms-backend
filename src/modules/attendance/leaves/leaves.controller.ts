import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional } from 'class-validator';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { AttendanceRepository } from '../attendance.repository';

import { AdjustEntitlementDto } from './dto/adjust-entitlement.dto';
import { AllocateEntitlementDto } from './dto/allocate-entitlement.dto';
import { BalanceQueryDto } from './dto/balance-query.dto';
import { BulkAllocateDto } from './dto/bulk-allocate.dto';
import { CreateLeaveRequestDto } from './dto/create-leave-request.dto';
import { CreateLeaveTypeDto } from './dto/create-leave-type.dto';
import { CreateShortLeaveDto } from './dto/create-short-leave.dto';
import { DecisionDto } from './dto/decision.dto';
import { LedgerQueryDto } from './dto/ledger-query.dto';
import { ListLeaveRequestsQueryDto } from './dto/list-leave-requests-query.dto';
import { RunConversionDto } from './dto/run-conversion.dto';
import { UpdateLeaveTypeDto } from './dto/update-leave-type.dto';

import { LeaveBalancesService } from './leave-balances.service';
import { LeaveRequestsService } from './leave-requests.service';
import type { Actor } from './leave-requests.service';
import { ShortLeavesService } from './short-leaves.service';

class ListLeaveTypesQueryDto {
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  include_inactive?: boolean;
}

function actorOf(user: AuthenticatedUserContext): Actor {
  return {
    userId: user.claims.sub,
    assignments: user.authorization.assignments,
  };
}

/*
 * ATT leaves (FR-ATT-010..021).
 */
@Controller('attendance')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class LeavesController {
  constructor(
    private readonly balancesService: LeaveBalancesService,
    private readonly leaveRequestsService: LeaveRequestsService,
    private readonly shortLeavesService: ShortLeavesService,
    private readonly attendanceRepository: AttendanceRepository,
  ) {}

  /* ------------------------------ leave types --------------------- */

  @Get('leave-types')
  @RequirePermission('att.leave_request.create', { scope: 'any' })
  getTypes(@Query() query: ListLeaveTypesQueryDto) {
    return this.balancesService.getTypes(query.include_inactive ?? false);
  }

  @Post('leave-types')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('att.leave_type.configure', { scope: 'tenant' })
  createType(
    @Body() dto: CreateLeaveTypeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.balancesService.createType(dto, user.claims.sub);
  }

  @Patch('leave-types/:id')
  @RequirePermission('att.leave_type.configure', { scope: 'tenant' })
  updateType(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateLeaveTypeDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.balancesService.updateType(id, dto, user.claims.sub);
  }

  /* ------------------------------ balances ------------------------ */

  @Post('leave-entitlements')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('att.leave_entitlement.configure', { scope: 'any' })
  allocate(
    @Body() dto: AllocateEntitlementDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.balancesService.allocate(dto, user.claims.sub, scope);
  }

  @Post('leave-entitlements/bulk')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.leave_entitlement.configure', { scope: 'any' })
  bulkAllocate(
    @Body() dto: BulkAllocateDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.balancesService.bulkAllocate(dto, user.claims.sub, scope);
  }

  @Patch('leave-entitlements/:id')
  @RequirePermission('att.leave_entitlement.configure', { scope: 'any' })
  adjust(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdjustEntitlementDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.balancesService.adjust(id, dto, user.claims.sub, scope);
  }

  @Get('leave-balances')
  @RequirePermission('att.leave_ledger.view', { scope: 'any' })
  getBalances(
    @Query() query: BalanceQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.balancesForQuery(query, user, scope);
  }

  @Get('leave-ledger')
  @RequirePermission('att.leave_ledger.view', { scope: 'any' })
  getLedger(
    @Query() query: LedgerQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.balancesService.getLedger(query, scope);
  }

  @Get('me/leave-balances')
  @RequirePermission('att.leave_request.create', { scope: 'any' })
  async myBalances(
    @Query() query: BalanceQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    const employeeId = await this.myEmployeeId(user);

    return this.balancesService.getBalances(employeeId, query.year, null);
  }

  @Get('me/leave-ledger')
  @RequirePermission('att.leave_request.create', { scope: 'any' })
  async myLedger(
    @Query() query: LedgerQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    const employeeId = await this.myEmployeeId(user);

    return this.balancesService.getLedger(
      { ...query, employee_id: employeeId },
      null,
    );
  }

  /* ------------------------------ leave requests ------------------ */

  @Post('leave-requests')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('att.leave_request.create', { scope: 'any' })
  createLeave(
    @Body() dto: CreateLeaveRequestDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.leaveRequestsService.create(dto, actorOf(user));
  }

  @Get('me/leave-requests')
  @RequirePermission('att.leave_request.create', { scope: 'any' })
  async myLeaves(
    @Query() query: ListLeaveRequestsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.leaveRequestsService.list(
      query,
      null,
      await this.myEmployeeId(user),
    );
  }

  @Get('leave-requests')
  @RequirePermission('att.leave_ledger.view', { scope: 'any' })
  listLeaves(
    @Query() query: ListLeaveRequestsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.leaveRequestsService.list(query, scope);
  }

  @Get('leave-requests/:id')
  @RequirePermission('att.leave_ledger.view', { scope: 'any' })
  getLeave(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.leaveRequestsService.getOne(id, scope);
  }

  @Post('leave-requests/:id/hr-decision')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.leave_request.hr_approve', { scope: 'any' })
  hrDecision(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecisionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.leaveRequestsService.hrDecision(id, dto, actorOf(user), scope);
  }

  @Post('leave-requests/:id/manager-decision')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.leave_request.approve', { scope: 'any' })
  managerDecision(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecisionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.leaveRequestsService.managerDecision(
      id,
      dto,
      actorOf(user),
      scope,
    );
  }

  @Post('leave-requests/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.leave_request.create', { scope: 'any' })
  cancelLeave(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.leaveRequestsService.cancel(id, actorOf(user));
  }

  /* ------------------------------ short leaves -------------------- */

  @Post('short-leave-requests')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('att.short_leave.create', { scope: 'any' })
  createShort(
    @Body() dto: CreateShortLeaveDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.shortLeavesService.create(dto, actorOf(user));
  }

  @Get('me/short-leave-requests')
  @RequirePermission('att.short_leave.create', { scope: 'any' })
  async myShort(
    @Query() query: ListLeaveRequestsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.shortLeavesService.list(
      query,
      null,
      await this.myEmployeeId(user),
    );
  }

  @Get('short-leave-requests')
  @RequirePermission('att.leave_ledger.view', { scope: 'any' })
  listShort(
    @Query() query: ListLeaveRequestsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shortLeavesService.list(query, scope);
  }

  @Post('short-leave-requests/:id/hr-decision')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.short_leave.hr_approve', { scope: 'any' })
  shortHrDecision(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecisionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shortLeavesService.decide(id, 'hr', dto, actorOf(user), scope);
  }

  @Post('short-leave-requests/:id/manager-decision')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.short_leave.approve', { scope: 'any' })
  shortManagerDecision(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecisionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shortLeavesService.decide(
      id,
      'manager',
      dto,
      actorOf(user),
      scope,
    );
  }

  @Post('short-leave-requests/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.short_leave.create', { scope: 'any' })
  cancelShort(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.shortLeavesService.cancel(id, actorOf(user));
  }

  @Post('short-leave-conversion/run')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.short_leave_conversion.run', { scope: 'any' })
  runConversion(
    @Body() dto: RunConversionDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.shortLeavesService.runConversion(dto, user.claims.sub, scope);
  }

  /* ------------------------------ helpers ------------------------- */

  private async balancesForQuery(
    query: BalanceQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const employeeId = query.employee_id ?? (await this.myEmployeeId(user));

    return this.balancesService.getBalances(employeeId, query.year, scope);
  }

  private async myEmployeeId(user: AuthenticatedUserContext): Promise<string> {
    const employeeId = await this.attendanceRepository.findEmployeeIdByUser(
      user.claims.sub,
    );

    if (!employeeId) {
      throw new ForbiddenException({
        code: 'NOT_LINKED_TO_EMPLOYEE',
        message: 'Your user is not linked to an employee file.',
      });
    }

    return employeeId;
  }
}
