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
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CarryOverPolicyDto, RunRolloverDto } from './dto/leave-rollover.dto';

import { LeaveRolloverService } from './leave-rollover.service';
import type {
  CarryOverPolicy,
  CarryOverRecord,
  RolloverResult,
} from './leave-rollover.service';

class CarryOversQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  year?: number;

  @IsOptional()
  @IsUUID()
  employee_id?: string;
}

/*
 * FR-ATT-022 — leave carry-over policy, manual rollover run, carry records.
 */
@Controller('attendance')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class LeaveRolloverController {
  constructor(private readonly rollover: LeaveRolloverService) {}

  @Get('leave-carry-over-policies')
  @RequirePermission('att.leave_ledger.view', { scope: 'any' })
  policies(): Promise<CarryOverPolicy[]> {
    return this.rollover.getPolicies();
  }

  @Put('leave-types/:id/carry-over-policy')
  @RequirePermission('att.leave_type.configure', { scope: 'tenant' })
  setPolicy(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CarryOverPolicyDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<CarryOverPolicy> {
    return this.rollover.setPolicy(id, dto, user.claims.sub);
  }

  @Get('leave-rollover/carry-overs')
  @RequirePermission('att.leave_ledger.view', { scope: 'any' })
  carryOvers(@Query() query: CarryOversQueryDto): Promise<CarryOverRecord[]> {
    return this.rollover.listCarryOvers(query.year, query.employee_id);
  }

  @Post('leave-rollover/run')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('att.leave_entitlement.configure', { scope: 'any' })
  run(
    @Body() dto: RunRolloverDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<RolloverResult> {
    return this.rollover.run(dto.year, user.claims.sub);
  }
}
