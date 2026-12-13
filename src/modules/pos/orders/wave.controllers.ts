import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Sse,
  UseGuards,
} from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import { distinctUntilChanged, from, map, switchMap, timer } from 'rxjs';
import type { Observable } from 'rxjs';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { requireAnyOfScope } from '../../../auth/authorization/any-of-permissions';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  AckBatchDto,
  AckListQueryDto,
  CopyOrderDto,
  CreateQuickNoteDto,
  DuplicateLineDto,
  EditLineModifiersDto,
  FavoritesQueryDto,
  FireCourseDto,
  HeldQueryDto,
  HoldCourseDto,
  HoldLineDto,
  PinFavoriteDto,
  PluListQueryDto,
  PluLookupQueryDto,
  QuickNotesQueryDto,
  StaffQueryDto,
  SetAckSettingsDto,
  SetPluDto,
  SwapLineDto,
  UpdateQuickNoteDto,
  WasteQueryDto,
} from './dto/wave.dto';
import { KitchenAckService } from './kitchen-ack.service';
import { LineOpsService } from './line-ops.service';
import { PosStaffService } from './pos-staff.service';
import { WaveCatalogService } from './wave-catalog.service';

/* W2_POS — line operations on an order (modifier edit, swap, duplicate, hold / fire). */
@Controller('pos/orders')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class WaveOrdersController {
  constructor(private readonly lineOps: LineOpsService) {}

  /* FR-POS-041: a sent line needs pos.void.apply + approver_pin (inside the service) */
  @Put(':id/lines/:lineId/modifiers')
  @RequirePermission('pos.order.update', { scope: 'any' })
  editModifiers(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: EditLineModifiersDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Ip() ip: string,
  ) {
    return this.lineOps.editModifiers(id, lineId, dto, user, scope, ip);
  }

  /* FR-POS-045 */
  @Post(':id/lines/:lineId/actions/swap')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  swap(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: SwapLineDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
    @Ip() ip: string,
  ) {
    return this.lineOps.swap(id, lineId, dto, user, scope, ip);
  }

  /* FR-POS-049 */
  @Post(':id/lines/:lineId/actions/duplicate')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  duplicate(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: DuplicateLineDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.lineOps.duplicateLine(id, lineId, dto, user, scope);
  }

  @Post(':id/actions/copy-from/:srcId')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  copyFrom(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('srcId', ParseUUIDPipe) srcId: string,
    @Body() dto: CopyOrderDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.lineOps.copyFrom(id, srcId, dto, user, scope);
  }

  /* FR-POS-057 */
  @Post(':id/lines/:lineId/actions/hold')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  hold(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() dto: HoldLineDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.lineOps.hold(id, lineId, dto, user, scope);
  }

  @Post(':id/lines/:lineId/actions/release')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  release(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.lineOps.release(id, lineId, user, scope);
  }

  @Post(':id/lines/:lineId/actions/fire')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  fire(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.lineOps.fire(id, lineId, user, scope);
  }

  /* FR-POS-056 */
  @Post(':id/actions/hold-course')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  holdCourse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: HoldCourseDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.lineOps.holdCourse(id, dto, user, scope);
  }

  @Post(':id/actions/fire-course')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.update', { scope: 'any' })
  fireCourse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: FireCourseDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.lineOps.fireCourse(id, dto, user, scope);
  }
}

/* W2_POS — kitchen: change acknowledgements, held lines. */
@Controller('pos/kitchen')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class WaveKitchenController {
  constructor(
    private readonly acks: KitchenAckService,
    private readonly lineOps: LineOpsService,
  ) {}

  @Get('acks')
  @RequirePermission('pos.kitchen.view', { scope: 'any' })
  listAcks(
    @Query() query: AckListQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.acks.list(query, scope);
  }

  @Post('acks/actions/acknowledge')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.kitchen.update', { scope: 'any' })
  acknowledgeMany(
    @Body() dto: AckBatchDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.acks.acknowledgeMany(dto.ids, user, scope);
  }

  @Post('acks/:id/actions/acknowledge')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.kitchen.update', { scope: 'any' })
  acknowledge(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.acks.acknowledge(id, user, scope);
  }

  @Get('ack-settings/:branchId')
  @RequirePermission('pos.settings.manage', { scope: 'any' })
  getAckSettings(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.acks.getSettings(branchId, scope);
  }

  @Put('ack-settings/:branchId')
  @RequirePermission('pos.settings.manage', { scope: 'any' })
  setAckSettings(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: SetAckSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.acks.setSettings(
      branchId,
      dto.ack_escalate_seconds,
      user.claims.sub,
      scope,
    );
  }

  @Get('held')
  @RequirePermission('pos.kitchen.view', { scope: 'any' })
  held(@Query() query: HeldQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.lineOps.held(query.branch_id, scope);
  }
}

/* W2_POS — order-taking helpers: favorites, PLU, quick notes, waste report. */
@Controller('pos')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class WaveCatalogController {
  constructor(
    private readonly catalog: WaveCatalogService,
    private readonly staff: PosStaffService,
  ) {}

  /*
   * B1: staff list for "transfer order" and the tip owner. Accepts either
   * permission, so the guard decorator is left off and the check is here.
   */
  @Get('staff')
  listStaff(
    @Query() query: StaffQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    const scope = requireAnyOfScope(user.authorization.assignments, [
      'pos.order.create',
      'pos.order.transfer',
    ]);

    assertBranchInScope(scope, query.branch_id);

    return this.staff.list(query.branch_id);
  }

  @Get('menu/favorites')
  @RequirePermission('pos.order.create', { scope: 'any' })
  favorites(
    @Query() query: FavoritesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.catalog.favorites(query, user.claims.sub, scope);
  }

  @Post('menu/favorites')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.order.create', { scope: 'any' })
  pin(
    @Body() dto: PinFavoriteDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.catalog.pin(dto, user.claims.sub, scope);
  }

  @Delete('menu/favorites/:itemId')
  @RequirePermission('pos.order.create', { scope: 'any' })
  unpin(
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Query() query: PluListQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.catalog.unpin(query.branch_id, itemId, user.claims.sub, scope);
  }

  @Get('menu/plu/:code')
  @RequirePermission('pos.order.create', { scope: 'any' })
  lookupPlu(
    @Param('code') code: string,
    @Query() query: PluLookupQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.catalog.lookupPlu(code, query, scope);
  }

  @Get('plu-codes')
  @RequirePermission('pos.order.create', { scope: 'any' })
  listPlu(
    @Query() query: PluListQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.catalog.listPlu(query.branch_id, scope);
  }

  @Put('plu-codes')
  @RequirePermission('pos.plu.manage', { scope: 'any' })
  setPlu(
    @Body() dto: SetPluDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.catalog.setPlu(dto, user.claims.sub, scope);
  }

  @Delete('plu-codes/:id')
  @RequirePermission('pos.plu.manage', { scope: 'any' })
  deletePlu(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.catalog.deletePlu(id, scope);
  }

  /*
   * B3: the cashier (pos.order.create) and the manager of the notes
   * (pos.quicknote.manage) can both read. Inactive notes are for the
   * manager only. No decorator: the check is in the handler.
   */
  @Get('quick-notes')
  listNotes(
    @Query() query: QuickNotesQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    const scope = requireAnyOfScope(user.authorization.assignments, [
      'pos.order.create',
      'pos.quicknote.manage',
    ]);

    if (query.include_inactive === 'true') {
      requireAnyOfScope(user.authorization.assignments, [
        'pos.quicknote.manage',
      ]);
    }

    return this.catalog.listNotes(query, scope);
  }

  @Post('quick-notes')
  @RequirePermission('pos.quicknote.manage', { scope: 'any' })
  createNote(
    @Body() dto: CreateQuickNoteDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.catalog.createNote(dto, user.claims.sub, scope);
  }

  @Patch('quick-notes/:id')
  @RequirePermission('pos.quicknote.manage', { scope: 'any' })
  updateNote(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateQuickNoteDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.catalog.updateNote(id, dto, scope);
  }

  @Delete('quick-notes/:id')
  @RequirePermission('pos.quicknote.manage', { scope: 'any' })
  deleteNote(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.catalog.deleteNote(id, scope);
  }

  @Get('waste-log')
  @RequirePermission('pos.waste.view', { scope: 'any' })
  waste(@Query() query: WasteQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.catalog.waste(query, scope);
  }
}

/* FR-POS-060 — live feed of the changes the kitchen has not acknowledged yet (polled every 2 s). */
@Controller('pos/stream')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class WaveStreamController {
  constructor(private readonly acks: KitchenAckService) {}

  @Sse('kitchen-acks')
  @RequirePermission('pos.kitchen.view', { scope: 'any' })
  kitchenAcks(
    @Query() query: AckListQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Observable<MessageEvent> {
    return timer(0, 2000).pipe(
      switchMap(() =>
        from(this.acks.list({ ...query, status: 'open' }, scope)),
      ),
      map((snapshot: unknown) => JSON.stringify(snapshot)),
      distinctUntilChanged(),
      map((data: string) => ({
        type: 'kitchen_acks',
        data: JSON.parse(data) as object,
      })),
    );
  }
}
