import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Sse,
  UseGuards,
} from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import type { Observable } from 'rxjs';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import type { DataScope } from '../../auth/authorization/data-scope';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentDataScope } from '../../auth/decorators/data-scope.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import {
  BatchPingDto,
  CloseTrackingLinkDto,
  CreateConsentDto,
  CreateTrackingLinkDto,
  HistoryQueryDto,
  ListConsentsQueryDto,
  LiveQueryDto,
  PingDto,
  UpdateTrackingLinkDto,
} from './dto/map.dto';
import { TrackingLinksService } from './tracking/tracking-links.service';
import { TrackingService } from './tracking/tracking.service';

@Controller('map')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class MapTrackingController {
  constructor(
    private readonly tracking: TrackingService,
    private readonly links: TrackingLinksService,
  ) {}

  /* ---------- FR-MAP-011 driver pings ---------- */

  @Post('driver-locations')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('map.tracking.report', { scope: 'any' })
  ping(
    @Body() dto: PingDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tracking.recordPing(dto, user.claims.sub, scope);
  }

  @Post('driver-locations/batch')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('map.tracking.report', { scope: 'any' })
  batch(
    @Body() dto: BatchPingDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.tracking.recordBatch(dto.pings, user.claims.sub, scope);
  }

  @Get('driver-locations/latest')
  @RequirePermission('map.tracking.view', { scope: 'any' })
  latest(@Query() q: LiveQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.tracking.latest(scope, q);
  }

  @Get('driver-locations/history')
  @RequirePermission('map.tracking.view', { scope: 'any' })
  history(@Query() q: HistoryQueryDto, @CurrentDataScope() scope: DataScope) {
    return this.tracking.history(q.driver_id, q.from, q.to, scope);
  }

  /* SSE; the Authorization header carries the JWT like /pos/stream */
  @Sse('driver-locations/live')
  @RequirePermission('map.tracking.view', { scope: 'any' })
  live(
    @Query() q: LiveQueryDto,
    @CurrentDataScope() scope: DataScope,
  ): Observable<MessageEvent> {
    return this.tracking.stream(scope, q);
  }

  /* ---------- FR-MAP-015 consent ---------- */

  @Get('consents')
  @RequirePermission('map.consent.manage', { scope: 'any' })
  consents(@Query() q: ListConsentsQueryDto) {
    return this.tracking.listConsents(q.driver_id);
  }

  @Post('consents')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('map.consent.manage', { scope: 'any' })
  grant(
    @Body() dto: CreateConsentDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.tracking.grantConsent(
      dto.driver_id,
      dto.notes,
      user.claims.sub,
    );
  }

  @Delete('consents/:id')
  @RequirePermission('map.consent.manage', { scope: 'any' })
  revoke(@Param('id', ParseUUIDPipe) id: string) {
    return this.tracking.revokeConsent(id);
  }

  /* ---------- FR-MAP-013 tracking links (staff side) ---------- */

  @Post('tracking-links')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('map.tracking_link.manage', { scope: 'any' })
  createLink(
    @Body() dto: CreateTrackingLinkDto,
    @CurrentUser() user: AuthenticatedUserContext,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.links.create(dto, user.claims.sub, scope);
  }

  @Get('tracking-links/:deliveryOrderId')
  @RequirePermission('map.tracking_link.manage', { scope: 'any' })
  getLink(
    @Param('deliveryOrderId', ParseUUIDPipe) deliveryOrderId: string,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.links.forOrder(deliveryOrderId, scope);
  }

  @Patch('tracking-links/:deliveryOrderId')
  @RequirePermission('map.tracking_link.manage', { scope: 'any' })
  updateLink(
    @Param('deliveryOrderId', ParseUUIDPipe) deliveryOrderId: string,
    @Body() dto: UpdateTrackingLinkDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.links.update(deliveryOrderId, dto, scope);
  }

  @Post('tracking-links/:deliveryOrderId/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('map.tracking_link.manage', { scope: 'any' })
  closeLink(
    @Param('deliveryOrderId', ParseUUIDPipe) deliveryOrderId: string,
    @Body() dto: CloseTrackingLinkDto,
    @CurrentDataScope() scope: DataScope,
  ) {
    return this.links.closeForOrder(deliveryOrderId, dto.status, scope);
  }
}
