import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { DrcReservationTablesService } from './drc-reservation-tables.service';
import { DrcUnpaidOrdersService } from './drc-unpaid-orders.service';
import {
  AssignTableDto,
  AutoAssignDto,
  FloorQueryDto,
  SeatReservationDto,
} from './dto/drc-glue.dto';

/* Z1_GLUE: reservation <-> table binding (floor view, assign, seat, no-show) and the unpaid-order sweep. */
@Controller('direct')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DrcGlueController {
  constructor(
    private readonly tables: DrcReservationTablesService,
    private readonly unpaid: DrcUnpaidOrdersService,
  ) {}

  @Get('reservations/floor')
  @RequirePermission('drc.reservation.manage', { scope: 'any' })
  floor(@Query() query: FloorQueryDto, @CurrentDataScope() scope: DataScope) {
    assertBranchInScope(scope, query.branch_id);

    return this.tables.floor(query, scope);
  }

  @Post('reservations/actions/auto-assign')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drc.reservation.manage', { scope: 'any' })
  autoAssign(
    @Body() dto: AutoAssignDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    assertBranchInScope(scope, dto.branch_id);

    return this.tables.autoAssign(dto, scope, user.claims.sub);
  }

  @Post('reservations/:id/table')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drc.reservation.manage', { scope: 'any' })
  assign(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignTableDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tables.assign(id, dto, scope, user.claims.sub);
  }

  @Delete('reservations/:id/table')
  @RequirePermission('drc.reservation.manage', { scope: 'any' })
  release(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tables.release(id, scope);
  }

  @Post('reservations/:id/seat')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drc.reservation.manage', { scope: 'any' })
  seat(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SeatReservationDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tables.seat(id, dto, scope, user.claims.sub);
  }

  @Post('reservations/:id/no-show')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drc.reservation.manage', { scope: 'any' })
  noShow(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tables.noShow(id, scope);
  }

  @Post('reservations/:id/complete')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drc.reservation.manage', { scope: 'any' })
  complete(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tables.complete(id, scope);
  }

  /* runs the same sweep as the 60 s timer, immediately (tenant-wide, so it needs all-branches scope) */
  @Post('orders/actions/expire-unpaid')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drc.order.manage', { scope: 'any' })
  expireUnpaid(@CurrentDataScope() scope: DataScope) {
    if (!scope.all_branches) {
      throw new ForbiddenException({
        code: 'ALL_BRANCHES_SCOPE_REQUIRED',
        message: 'Requires all-branches scope',
      });
    }

    return this.unpaid.expireDue(true);
  }
}
