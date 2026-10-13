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
import { SelfService } from '../../../auth/decorators/self-service.decorator';

import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CreateAdvanceDto } from './dto/create-advance.dto';
import { DisburseAdvanceDto } from './dto/disburse-advance.dto';
import { HrApproveAdvanceDto } from './dto/hr-approve-advance.dto';
import { ListAdvancesQueryDto } from './dto/list-advances-query.dto';
import { AdvanceNoteDto, AdvanceReasonDto } from './dto/note.dto';
import { RecordRepaymentDto } from './dto/record-repayment.dto';

import { AdvancesService } from './advances.service';
import type { AdvanceActor } from './advances.service';
import type { AdvanceDetail, AdvanceRequestView } from './advances.types';

function actorOf(user: AuthenticatedUserContext): AdvanceActor {
  return {
    userId: user.claims.sub,
    assignments: user.authorization.assignments,
  };
}

/*
 * Phase 6 — employee advances (ADV).
 */
@Controller('employee-advances')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class AdvancesController {
  constructor(private readonly advancesService: AdvancesService) {}

  @Post('requests')
  @SelfService('hr.advance.create', 'target')
  create(
    @Body() dto: CreateAdvanceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AdvanceRequestView> {
    return this.advancesService.create(dto, actorOf(user), scope);
  }

  @Get('requests')
  @RequirePermission('hr.advance.view', { scope: 'any' })
  list(
    @Query() query: ListAdvancesQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{
    items: AdvanceRequestView[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.advancesService.list(query, scope);
  }

  @Get('me/requests')
  @SelfService('hr.advance.create', 'self')
  mine(
    @Query() query: ListAdvancesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{
    items: AdvanceDetail[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.advancesService.listMine(user.claims.sub, query);
  }

  @Get('requests/:id')
  @RequirePermission('hr.advance.view', { scope: 'any' })
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AdvanceDetail> {
    return this.advancesService.getDetail(id, scope);
  }

  @Post('requests/:id/actions/manager-approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.advance.manager_approve', { scope: 'any' })
  managerApprove(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdvanceNoteDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AdvanceDetail> {
    return this.advancesService.managerApprove(
      id,
      dto.note,
      actorOf(user),
      scope,
    );
  }

  @Post('requests/:id/actions/hr-approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.advance.hr_approve', { scope: 'any' })
  hrApprove(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: HrApproveAdvanceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AdvanceDetail> {
    return this.advancesService.hrApprove(id, dto, actorOf(user), scope);
  }

  @Post('requests/:id/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.advance.view', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdvanceReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AdvanceDetail> {
    return this.advancesService.reject(id, dto.reason, actorOf(user), scope);
  }

  @Post('requests/:id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @SelfService('hr.advance.create', 'action')
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AdvanceDetail> {
    return this.advancesService.cancel(id, actorOf(user), scope);
  }

  @Post('requests/:id/actions/disburse')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.advance.disburse', { scope: 'any' })
  disburse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DisburseAdvanceDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AdvanceDetail> {
    return this.advancesService.disburse(id, dto, actorOf(user), scope);
  }

  @Post('requests/:id/repayments')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.advance.repayment.record', { scope: 'any' })
  repay(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecordRepaymentDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<AdvanceDetail> {
    return this.advancesService.recordRepayment(
      id,
      dto,
      idempotencyKey,
      actorOf(user),
      scope,
    );
  }
}
