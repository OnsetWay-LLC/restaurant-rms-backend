import { Injectable, UnauthorizedException } from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { defer, EMPTY, from, interval, merge, timer } from 'rxjs';
import type { Observable } from 'rxjs';
import {
  catchError,
  concatMap,
  filter,
  map,
  mergeMap,
  takeUntil,
} from 'rxjs/operators';

import { toView } from './notifications-inbox.service';
import { NotificationsStreamBus } from './notifications-stream.bus';
import type { StreamSignal } from './notifications-stream.bus';
import { NotificationsRepository } from './notifications.repository';

const TICKET_TTL_MS = 30_000;
const HEARTBEAT_MS = 25_000;
/*
 * A stream lives at most one hour; the frontend reconnects with a new
 * ticket (so a signed-out session does not keep a stream for ever).
 */
const MAX_STREAM_MS = 60 * 60_000;
/*
 * On reconnect the rows of the last minute before Last-Event-ID are sent
 * again (a row is stamped when its transaction starts); the frontend
 * upserts by id.
 */
const REPLAY_MARGIN_MS = 60_000;
const REPLAY_LIMIT = 50;

/*
 * NTF N-4 — live notifications over Server-Sent Events.
 * EventSource cannot send an Authorization header, and an access token
 * in the URL would end up in logs, so the stream is opened with a short
 * one-time ticket (POST /notifications/stream-ticket).
 */
@Injectable()
export class NotificationsStreamService {
  private readonly tickets = new Map<
    string,
    { userId: string; expiresAt: number }
  >();

  constructor(
    private readonly repository: NotificationsRepository,
    private readonly bus: NotificationsStreamBus,
  ) {}

  issueTicket(userId: string): { ticket: string; expires_at: string } {
    const now = Date.now();

    for (const [key, entry] of this.tickets) {
      if (entry.expiresAt <= now) this.tickets.delete(key);
    }

    const ticket = randomBytes(32).toString('base64url');
    const expiresAt = now + TICKET_TTL_MS;

    this.tickets.set(ticket, { userId, expiresAt });

    return { ticket, expires_at: new Date(expiresAt).toISOString() };
  }

  /*
   * One use only, 30 seconds.
   */
  redeem(ticket: string | undefined): string {
    const entry = ticket ? this.tickets.get(ticket) : undefined;

    if (ticket) this.tickets.delete(ticket);

    if (!entry || entry.expiresAt <= Date.now()) {
      throw new UnauthorizedException({
        code: 'INVALID_STREAM_TICKET',
        message: 'The stream ticket is invalid or expired. Request a new one.',
      });
    }

    return entry.userId;
  }

  stream(userId: string, lastEventId?: string): Observable<MessageEvent> {
    const since = Number(lastEventId);
    const replayFrom =
      lastEventId && Number.isFinite(since) && since > 0
        ? new Date(since - REPLAY_MARGIN_MS)
        : null;

    const initial = defer(() => from(this.initialEvents(userId, replayFrom)));
    const live = this.bus.signals.pipe(
      filter(
        (signal) => signal.kind === 'menu_changed' || signal.userId === userId,
      ),
      concatMap((signal) =>
        from(this.eventsFor(userId, signal)).pipe(catchError(() => EMPTY)),
      ),
    );
    const heartbeat = interval(HEARTBEAT_MS).pipe(
      map(() => this.event('heartbeat', { at: new Date().toISOString() })),
    );

    return merge(
      initial.pipe(
        mergeMap((events) => from(events)),
        catchError(() => EMPTY),
      ),
      live.pipe(mergeMap((events) => from(events))),
      heartbeat,
    ).pipe(takeUntil(timer(MAX_STREAM_MS)));
  }

  /*
   * Connect: the counts; reconnect with Last-Event-ID: the rows since
   * then, then the counts.
   */
  private async initialEvents(
    userId: string,
    replayFrom: Date | null,
  ): Promise<MessageEvent[]> {
    const events: MessageEvent[] = [];

    if (replayFrom) {
      const rows = await this.repository.listInbox(
        userId,
        {},
        null,
        REPLAY_LIMIT,
      );

      for (const row of rows.reverse()) {
        if (new Date(row.created_at).getTime() > replayFrom.getTime()) {
          events.push(this.event('notification.created', toView(row)));
        }
      }
    }

    events.push(await this.countsEvent(userId));

    return events;
  }

  private async eventsFor(
    userId: string,
    signal: StreamSignal,
  ): Promise<MessageEvent[]> {
    if (signal.kind === 'menu_changed') {
      return [
        this.event('menu.changed', {
          branch_id: signal.branchId,
          version: signal.version,
        }),
      ];
    }

    if (signal.kind === 'counts') return [await this.countsEvent(userId)];

    const row = await this.repository.findView(userId, signal.rowId);
    const events: MessageEvent[] = [];

    if (row) {
      events.push(
        this.event(
          signal.kind === 'created'
            ? 'notification.created'
            : 'notification.updated',
          toView(row),
        ),
      );
    }

    events.push(await this.countsEvent(userId));

    return events;
  }

  private async countsEvent(userId: string): Promise<MessageEvent> {
    return this.event('counts.changed', await this.repository.counts(userId));
  }

  private event(type: string, data: object): MessageEvent {
    return { type, data, id: String(Date.now()) };
  }
}
