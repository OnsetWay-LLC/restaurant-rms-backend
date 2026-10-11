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
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';

import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { CreateShiftSwapDto } from './dto/create-shift-swap.dto';
import { ListShiftSwapsQueryDto } from './dto/list-shift-swaps-query.dto';
import { SwapCandidatesQueryDto } from './dto/swap-candidates-query.dto';
import { SwapReasonDto } from './dto/swap-reason.dto';

import { ShiftSwapsService } from './shift-swaps.service';
import type { SwapActor } from './shift-swaps.service';
import type { ShiftSwapView, SwapCandidate } from './shift-swaps.types';

function actorOf(user: AuthenticatedUserContext): SwapActor {
  return {
    userId: user.claims.sub,
    assignments: user.authorization.assignments,
  };
}

/*
 * FR-HRM-007 — shift swap requests.
 */
@Controller('hr')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class ShiftSwapsController {
  constructor(private readonly shiftSwapsService: ShiftSwapsService) {}

  @Post('shift-swap-requests')
  @RequirePermission('hr.shift_swap.create', { scope: 'any' })
  create(
    @Body() dto: CreateShiftSwapDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ShiftSwapView> {
    return this.shiftSwapsService.create(dto, actorOf(user));
  }

  /*
   * The colleague picker of the employee (no hr.employee.view needed).
   */
  @Get('shift-swap-requests/candidates')
  @RequirePermission('hr.shift_swap.create', { scope: 'any' })
  candidates(
    @Query() query: SwapCandidatesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{ shift_assignment_id: string; candidates: SwapCandidate[] }> {
    return this.shiftSwapsService.candidates(
      query.shift_assignment_id,
      user.claims.sub,
    );
  }

  @Get('shift-swap-requests')
  @RequirePermission('hr.shift_swap.approve', { scope: 'any' })
  list(
    @Query() query: ListShiftSwapsQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Promise<{
    items: ShiftSwapView[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.shiftSwapsService.list(query, scope);
  }

  @Get('me/shift-swap-requests')
  @RequirePermission('hr.shift_swap.create', { scope: 'any' })
  mine(
    @Query() query: ListShiftSwapsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<{
    items: ShiftSwapView[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.shiftSwapsService.listMine(user.claims.sub, query);
  }

  @Post('shift-swap-requests/:id/actions/approve-peer')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.shift_swap.create', { scope: 'any' })
  approvePeer(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ShiftSwapView> {
    return this.shiftSwapsService.approvePeer(id, actorOf(user));
  }

  @Post('shift-swap-requests/:id/actions/approve-manager')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.shift_swap.approve', { scope: 'any' })
  approveManager(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ShiftSwapView> {
    return this.shiftSwapsService.approveManager(id, actorOf(user), scope);
  }

  @Post('shift-swap-requests/:id/actions/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.shift_swap.create', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SwapReasonDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Promise<ShiftSwapView> {
    return this.shiftSwapsService.reject(id, dto.reason, actorOf(user), scope);
  }

  @Post('shift-swap-requests/:id/actions/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('hr.shift_swap.create', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<ShiftSwapView> {
    return this.shiftSwapsService.cancel(id, actorOf(user));
  }
}
