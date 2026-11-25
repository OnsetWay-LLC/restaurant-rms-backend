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
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  AddCallNoteDto,
  CreateEqualSharesDto,
  KitchenArchiveQueryDto,
  RiskQueryDto,
} from './dto/gaps.dto';
import { TipsQueryDto } from './dto/ops.dto';
import { KitchenArchiveService } from './kitchen-archive.service';
import { OrderGapsService } from './order-gaps.service';
import { OrderUndoService } from './order-undo.service';
import { RiskService } from './risk.service';
import { TipsService } from './tips.service';

/* B9 undo, B18 call notes, D1 equal-split shares. */
@Controller('pos/orders')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class OrderGapsController {
  constructor(
    private readonly undoService: OrderUndoService,
    private readonly gaps: OrderGapsService,
  ) {}

  @Post(':id/actions/undo')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.undo', { scope: 'any' })
  undo(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.undoService.undo(id, user, scope);
  }

  @Post(':id/notes')
  @RequirePermission('pos.order.update', { scope: 'any' })
  addNote(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddCallNoteDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.gaps.addNote(id, dto.text, user, scope);
  }

  @Get(':id/notes')
  @RequirePermission('pos.order.view', { scope: 'any' })
  notes(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.gaps.listNotes(id, user, scope);
  }

  @Post(':id/split-equal/actions/create')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  createShares(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateEqualSharesDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.gaps.createEqualShares(id, dto.parts, user, scope);
  }

  @Get(':id/split-equal/shares')
  @RequirePermission('pos.order.view', { scope: 'any' })
  shares(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.gaps.listShares(id, user, scope);
  }
}

/* B14 — employee risk score. */
@Controller('pos/employees')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class EmployeeRiskController {
  constructor(private readonly risk: RiskService) {}

  @Get(':userId/risk')
  @RequirePermission('pos.risk.view', { scope: 'any' })
  employee(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Query() query: RiskQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.risk.employee(userId, query.branch_id, user, scope);
  }
}

/* B19 — kitchen ticket history. */
@Controller('pos/kitchen/tickets')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class KitchenArchiveController {
  constructor(private readonly archive: KitchenArchiveService) {}

  @Get('archive')
  @RequirePermission('pos.kitchen.view', { scope: 'any' })
  history(
    @Query() query: KitchenArchiveQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.archive.history(query, scope);
  }
}

/* B4 — shared tips pool (tip_mode = shared_by_hours). */
@Controller('pos/tips')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TipsPoolController {
  constructor(private readonly tips: TipsService) {}

  @Get('pool')
  @RequirePermission('pos.tips.view', { scope: 'any' })
  pool(@Query() query: TipsQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.tips.pool(query, scope);
  }
}
