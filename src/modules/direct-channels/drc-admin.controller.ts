import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseEnumPipe,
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

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../auth/authorization/permission-check';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { DrcMenuService } from './drc-menu.service';
import { DrcOrdersService } from './drc-orders.service';
import { DrcReservationsService } from './drc-reservations.service';
import { DrcServiceCallsService } from './drc-service-calls.service';
import { DrcSettingsService } from './drc-settings.service';
import {
  BranchQueryDto,
  CancelOrderDto,
  OrdersQueryDto,
  ReservationSettingsDto,
  ReservationsQueryDto,
  SeoUpsertDto,
  SetReservationStatusDto,
  UpdateDrcSettingsDto,
} from './dto/drc-admin.dto';
import {
  CatalogItemDto,
  ServiceHistoryQueryDto,
  ServiceSettingsDto,
  UpdateCatalogItemDto,
} from './dto/drc-service.dto';

enum SeoEntity {
  branch = 'branch',
  category = 'category',
  item = 'item',
}

/* Staff side of direct channels: settings, SEO, online orders, reservations. */
@Controller('direct')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DrcAdminController {
  constructor(
    private readonly settings: DrcSettingsService,
    private readonly menu: DrcMenuService,
    private readonly orders: DrcOrdersService,
    private readonly reservations: DrcReservationsService,
    private readonly service: DrcServiceCallsService,
  ) {}

  /* ---------------- online settings ---------------- */

  @Get('settings')
  @RequirePermission('drc.settings.manage', { scope: 'any' })
  getSettings(
    @Query() query: BranchQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    assertBranchInScope(scope, query.branch_id);

    return this.settings.get(query.branch_id);
  }

  @Put('settings')
  @RequirePermission('drc.settings.manage', { scope: 'any' })
  updateSettings(
    @Query() query: BranchQueryDto,
    @Body() dto: UpdateDrcSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    assertBranchInScope(scope, query.branch_id);

    return this.settings.update(query.branch_id, dto, user.claims.sub);
  }

  /* ---------------- SEO ---------------- */

  @Put('seo/:entityType/:entityId')
  @RequirePermission('drc.settings.manage', { scope: 'any' })
  upsertSeo(
    @Param('entityType', new ParseEnumPipe(SeoEntity)) entityType: SeoEntity,
    @Param('entityId', ParseUUIDPipe) entityId: string,
    @Body() dto: SeoUpsertDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.menu.upsertSeo(entityType, entityId, dto, user.claims.sub);
  }

  @Delete('seo/:entityType/:entityId')
  @RequirePermission('drc.settings.manage', { scope: 'any' })
  deleteSeo(
    @Param('entityType', new ParseEnumPipe(SeoEntity)) entityType: SeoEntity,
    @Param('entityId', ParseUUIDPipe) entityId: string,
    @Query('locale') locale: string,
  ) {
    return this.menu.deleteSeo(entityType, entityId, locale ?? '');
  }

  /* ---------------- online orders ---------------- */

  @Get('orders')
  @RequirePermission('drc.order.view', { scope: 'any' })
  listOrders(
    @Query() query: OrdersQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.listForStaff(query, scope);
  }

  @Get('orders/:id')
  @RequirePermission('drc.order.view', { scope: 'any' })
  getOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.getForStaff(id, scope);
  }

  /* retry the hand-over to the POS */
  @Post('orders/:id/push')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drc.order.manage', { scope: 'any' })
  push(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.pushForStaff(id, scope);
  }

  @Post('orders/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drc.order.manage', { scope: 'any' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelOrderDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.cancelByStaff(id, scope, dto.reason, false);
  }

  @Post('orders/:id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drc.order.manage', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelOrderDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.orders.cancelByStaff(id, scope, dto.reason, true);
  }

  /* ---------------- reservations ---------------- */

  @Get('reservation-settings')
  @RequirePermission('drc.settings.manage', { scope: 'any' })
  getReservationSettings(
    @Query() query: BranchQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    assertBranchInScope(scope, query.branch_id);

    return this.reservations.rsvSettings(query.branch_id);
  }

  @Put('reservation-settings')
  @RequirePermission('drc.settings.manage', { scope: 'any' })
  updateReservationSettings(
    @Query() query: BranchQueryDto,
    @Body() dto: ReservationSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.reservations.updateSettings(
      query.branch_id,
      dto,
      scope,
      user.claims.sub,
    );
  }

  /*
   * These two GET routes have no @RequirePermission (access is the OR check
   * below), so the guard never builds a data scope. The branch was just
   * checked for the user, so the scope is exactly that branch.
   */
  private branchScope(branchId: string): DataScope {
    return {
      all_branches: false,
      branch_ids: [branchId],
      excluded_branch_ids: [],
    };
  }

  /* C13: read access for drc.reservation.manage OR pos.order.view (the cashier sees the bookings); checked here, no new permission code */
  private assertCanReadReservations(
    user: AuthenticatedUserContext,
    branchId: string,
  ): void {
    const ok = ['drc.reservation.manage', 'pos.order.view'].some((code) =>
      hasPermissionForBranch(user.authorization.assignments, code, branchId),
    );

    if (!ok) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot see the reservations of this branch.',
      });
    }
  }

  @Get('reservations')
  listReservations(
    @Query() query: ReservationsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    this.assertCanReadReservations(user, query.branch_id);

    return this.reservations.list(query, this.branchScope(query.branch_id));
  }

  @Get('reservation-message')
  getReservationMessage(
    @Query() query: BranchQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    this.assertCanReadReservations(user, query.branch_id);

    return this.reservations.getMessage(
      query.branch_id,
      this.branchScope(query.branch_id),
    );
  }

  @Put('reservation-message')
  @RequirePermission('drc.settings.manage', { scope: 'any' })
  putReservationMessage(
    @Query() query: BranchQueryDto,
    @Body() body: { template?: unknown; language?: unknown },
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.reservations.putMessage(
      query.branch_id,
      body,
      scope,
      user.claims.sub,
    );
  }

  @Post('reservations/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('drc.reservation.manage', { scope: 'any' })
  cancelReservation(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelOrderDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.reservations.cancelByStaff(id, scope, dto.reason);
  }

  /* C18: change the status; drc.reservation.manage or the cashier (pos.order.create), checked here (no new code) */
  @Post('reservations/:id/status')
  @HttpCode(HttpStatus.OK)
  async setReservationStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetReservationStatusDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    const branchId = await this.reservations.branchOf(id);
    const ok = ['drc.reservation.manage', 'pos.order.create'].some((code) =>
      hasPermissionForBranch(user.authorization.assignments, code, branchId),
    );

    if (!ok) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot change the reservations of this branch.',
      });
    }

    return this.reservations.setStatus(
      id,
      dto,
      this.branchScope(branchId),
      user.claims.sub,
    );
  }

  /* ---------------- service-call catalog and settings (pos.qr.manage) ---------------- */

  @Get('service-catalog')
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  catalog(
    @Query() query: BranchQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    assertBranchInScope(scope, query.branch_id);

    return this.service.catalog(query.branch_id, false);
  }

  @Post('service-catalog')
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  createCatalog(
    @Body() dto: CatalogItemDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.createCatalogItem(dto, scope);
  }

  @Post('service-catalog/seed-defaults')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  seedCatalog(
    @Body() dto: BranchQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.seedDefaults(dto.branch_id, scope);
  }

  @Patch('service-catalog/:id')
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  updateCatalog(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCatalogItemDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.updateCatalogItem(id, dto, scope);
  }

  @Delete('service-catalog/:id')
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  deleteCatalog(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.deleteCatalogItem(id, scope);
  }

  @Get('service-settings')
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  getServiceSettings(
    @Query() query: BranchQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    assertBranchInScope(scope, query.branch_id);

    return this.service.settings(query.branch_id);
  }

  @Put('service-settings')
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  updateServiceSettings(
    @Query() query: BranchQueryDto,
    @Body() dto: ServiceSettingsDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.updateSettings(
      query.branch_id,
      dto,
      scope,
      user.claims.sub,
    );
  }
}

/* The waiter / POS screen: the ringing calls with TABLE NUMBER and items. */
@Controller('pos/service-calls')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class DrcServiceCallsController {
  constructor(private readonly service: DrcServiceCallsService) {}

  @Get()
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  list(@Query() query: BranchQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.service.snapshot(query.branch_id, scope);
  }

  /* SSE (send the JWT in the Authorization header like /pos/qr/stream): a new event on every change AND on every ring */
  @Sse('stream')
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  live(
    @Query() query: BranchQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Observable<MessageEvent> {
    return timer(0, 2000).pipe(
      switchMap(() => from(this.service.snapshot(query.branch_id, scope))),
      map((snapshot: unknown) => JSON.stringify(snapshot)),
      distinctUntilChanged(),
      map((data: string) => ({
        type: 'service-calls',
        data: JSON.parse(data) as object,
      })),
    );
  }

  @Get('history')
  @RequirePermission('pos.qr.report', { scope: 'any' })
  history(
    @Query() query: ServiceHistoryQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.history(query, scope);
  }

  @Get('report')
  @RequirePermission('pos.qr.report', { scope: 'any' })
  report(
    @Query() query: ServiceHistoryQueryDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.report(query, scope);
  }

  @Post(':id/acknowledge')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  acknowledge(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.acknowledge(id, user, scope);
  }

  @Post(':id/resolve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  resolve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.service.resolve(id, user, scope);
  }
}
