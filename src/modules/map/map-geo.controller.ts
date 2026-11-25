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

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../auth/guards/permission.guard';

import { MapAddressesService } from './addresses/map-addresses.service';
import {
  DistanceMatrixDto,
  GeocodeQueryDto,
  OptimizeRouteDto,
  ReconcileAddressDto,
  ReverseQueryDto,
} from './dto/map.dto';
import { GeocodeService } from './geocode/geocode.service';
import { RoutingService } from './routing/routing.service';

@Controller('map')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class MapGeoController {
  constructor(
    private readonly geocode: GeocodeService,
    private readonly routing: RoutingService,
    private readonly addresses: MapAddressesService,
  ) {}

  /* ---------- FR-MAP-004/005/006 ---------- */

  @Get('geocode')
  @RequirePermission('map.geocode.use', { scope: 'any' })
  search(@Query() q: GeocodeQueryDto) {
    return this.geocode.geocode(q.q, q.country, q.limit ?? 5);
  }

  @Get('reverse-geocode')
  @RequirePermission('map.geocode.use', { scope: 'any' })
  reverse(@Query() q: ReverseQueryDto) {
    return this.geocode.reverse(q.lat, q.lng);
  }

  /* ---------- FR-MAP-009 / 010 ---------- */

  @Post('distance-matrix')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('map.geocode.use', { scope: 'any' })
  matrix(@Body() dto: DistanceMatrixDto) {
    return this.routing.distanceMatrix(
      dto.origin,
      dto.destinations,
      dto.travel_mode,
    );
  }

  @Post('routes/optimize')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('map.geocode.use', { scope: 'any' })
  optimize(
    @Body() dto: OptimizeRouteDto,
    @CurrentUser() user: AuthenticatedUserContext,
  ) {
    return this.routing.optimize(dto, user.claims.sub);
  }

  @Get('routes/:tripId')
  @RequirePermission('map.geocode.use', { scope: 'any' })
  route(@Param('tripId', ParseUUIDPipe) tripId: string) {
    return this.routing.latestForTrip(tripId);
  }

  /* ---------- FR-MAP-003 / 017: customer address coordinates ---------- */

  @Get('addresses/:id/check')
  @RequirePermission('map.geocode.use', { scope: 'any' })
  check(@Param('id', ParseUUIDPipe) id: string) {
    return this.addresses.check(id);
  }

  @Post('addresses/:id/reconcile-geocode')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('map.address.geocode', { scope: 'any' })
  reconcile(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReconcileAddressDto,
  ) {
    return this.addresses.reconcile(id, dto.force ?? false);
  }
}
