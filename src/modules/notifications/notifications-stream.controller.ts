import {
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Sse,
  UseGuards,
} from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import type { Observable } from 'rxjs';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';

import { NotificationsStreamService } from './notifications-stream.service';

/*
 * NTF N-4 — live stream. The ticket endpoint needs the access token;
 * the stream itself is opened with the ticket (EventSource has no
 * headers).
 */
@Controller('notifications')
export class NotificationsStreamController {
  constructor(private readonly streams: NotificationsStreamService) {}

  @Post('stream-ticket')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  ticket(@CurrentUser() user: AuthenticatedUserContext): {
    ticket: string;
    expires_at: string;
  } {
    return this.streams.issueTicket(user.claims.sub);
  }

  @Sse('stream')
  stream(
    @Query('ticket') ticket: string | undefined,
    @Query('last_event_id') lastEventIdQuery: string | undefined,
    @Headers('last-event-id') lastEventIdHeader: string | undefined,
  ): Observable<MessageEvent> {
    const userId = this.streams.redeem(ticket);

    return this.streams.stream(userId, lastEventIdHeader ?? lastEventIdQuery);
  }
}
