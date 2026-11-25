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
  Sse,
  UseGuards,
} from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import { distinctUntilChanged, from, map, switchMap, timer } from 'rxjs';
import type { Observable } from 'rxjs';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import { NotificationsQueryDto } from './dto/qr-admin.dto';
import {
  ConvertDraftDto,
  CreateTrackerDto,
  ListDraftsQueryDto,
  ListRequestsQueryDto,
  ReassignRequestDto,
  RejectDraftDto,
} from './dto/qr-serve.dto';
import { QrConvertService } from './qr-convert.service';
import { QrNotifyService } from './qr-notify.service';
import { QrRequestsService } from './qr-requests.service';
import { QrStreamService } from './qr-stream.service';
import { QrTrackerService } from './qr-tracker.service';

/* F2 / F3 / F4 / F6 - the floor: waiter calls, drafts, notifications, receipt trackers, live stream. */
@Controller('pos/qr')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class QrServeController {
  constructor(
    private readonly requests: QrRequestsService,
    private readonly drafts: QrConvertService,
    private readonly notify: QrNotifyService,
    private readonly stream: QrStreamService,
    private readonly trackers: QrTrackerService,
  ) {}

  /* ---------- calls ---------- */

  @Get('requests')
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  listRequests(
    @Query() query: ListRequestsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.requests.list(query, user, scope);
  }

  @Post('requests/:id/acknowledge')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  acknowledge(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.requests.acknowledge(id, user, scope);
  }

  @Post('requests/:id/resolve')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  resolve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.requests.resolve(id, user, scope);
  }

  @Post('requests/:id/reassign')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.qr.manage', { scope: 'any' })
  reassign(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReassignRequestDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.requests.reassign(id, dto.user_id, user, scope);
  }

  /* ---------- drafts ---------- */

  @Get('drafts')
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  listDrafts(
    @Query() query: ListDraftsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.drafts.list(query, user, scope);
  }

  @Get('drafts/:id')
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  getDraft(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.drafts.get(id, user, scope);
  }

  @Post('drafts/:id/convert')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  convert(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConvertDraftDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.drafts.convert(id, dto, user, scope);
  }

  @Post('drafts/:id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectDraftDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.drafts.reject(id, dto.reason, user, scope);
  }

  /* ---------- notifications ---------- */

  @Get('notifications')
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  notifications(
    @Query() query: NotificationsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.notify.list(query, user, scope);
  }

  @Post('notifications/:id/read')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  markRead(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.notify.markRead(id, user, scope);
  }

  /* ---------- trackers (receipt QR) ---------- */

  @Post('trackers')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  createTracker(
    @Body() dto: CreateTrackerDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.trackers.forStaff(dto.order_id, scope);
  }

  @Get('trackers/by-order/:orderId')
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  getTracker(
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.trackers.forStaff(orderId, scope);
  }

  @Post('trackers/by-order/:orderId/resend-ready')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  resendReady(
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.trackers.resendReady(orderId, user, scope);
  }

  /* ---------- live stream (SSE, Authorization header like /pos/stream) ---------- */

  @Sse('stream')
  @RequirePermission('pos.qr.serve', { scope: 'any' })
  live(
    @Query() query: ListRequestsQueryDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ): Observable<MessageEvent> {
    return timer(0, 2000).pipe(
      switchMap(() => from(this.stream.snapshot(query, user, scope))),
      map((snapshot: unknown) => JSON.stringify(snapshot)),
      distinctUntilChanged(),
      map((data: string) => ({ type: 'qr', data: JSON.parse(data) as object })),
    );
  }
}
