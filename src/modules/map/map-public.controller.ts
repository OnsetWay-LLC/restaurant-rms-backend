import {
  Controller,
  Get,
  Ip,
  NotFoundException,
  Param,
  Sse,
} from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import {
  distinctUntilChanged,
  from,
  map,
  switchMap,
  take,
  takeWhile,
  timer,
} from 'rxjs';
import type { Observable } from 'rxjs';

import { MapRateLimiter } from './common/map-rate-limiter.service';
import { TrackingLinksService } from './tracking/tracking-links.service';
import type { PublicTracking } from './tracking/tracking-links.service';

const MINUTE = 60_000;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,40}$/;

type StreamValue = PublicTracking | { expired: true };

/*
 * PUBLIC endpoints (no JWT): the customer's tracking page. The token in the
 * path is the only credential; every call is rate limited per IP and a
 * malformed token is rejected before touching the database.
 */
@Controller('public/map')
export class MapPublicController {
  constructor(
    private readonly links: TrackingLinksService,
    private readonly limiter: MapRateLimiter,
  ) {}

  private guard(ip: string, token: string, limit: number, scope: string): void {
    this.limiter.check(`${scope}:${ip}`, limit, MINUTE);

    if (!TOKEN_SHAPE.test(token)) {
      /* guessing attempts burn a stricter budget */
      this.limiter.check(`bad-token:${ip}`, 10, MINUTE);

      throw new NotFoundException({
        code: 'MAP_TRACKING_LINK_NOT_FOUND',
        message: 'This tracking link is not valid.',
      });
    }
  }

  @Get('track/:token')
  view(@Param('token') token: string, @Ip() ip: string) {
    this.guard(ip, token, 60, 'track');

    return this.links.publicView(token);
  }

  /* one event per change, closes when the order is finished or the link expires */
  @Sse('track/:token/stream')
  stream(
    @Param('token') token: string,
    @Ip() ip: string,
  ): Observable<MessageEvent> {
    this.guard(ip, token, 10, 'track-stream');

    return timer(0, 5000).pipe(
      take(2000),
      switchMap(() =>
        from(
          this.links.publicView(token).then(
            (v): StreamValue => v,
            (): StreamValue => ({ expired: true }),
          ),
        ),
      ),
      takeWhile((v) => !('expired' in v) && !v.finished, true),
      map((v) => JSON.stringify(v)),
      distinctUntilChanged(),
      map((data: string): MessageEvent => ({
        type: 'tracking',
        data: JSON.parse(data) as object,
      })),
    );
  }
}
