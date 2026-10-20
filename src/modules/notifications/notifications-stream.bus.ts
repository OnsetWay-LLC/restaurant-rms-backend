import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';
import { Subject } from 'rxjs';
import type { Observable } from 'rxjs';

/*
 * NTF N-4 — in-process signal bus for the live stream (SSE). A signal
 * only says "this user's row changed"; the stream reads the row itself.
 * One server process: with several instances this becomes Postgres
 * LISTEN/NOTIFY or Redis (same interface).
 */
export type StreamSignal =
  | { userId: string; kind: 'created' | 'updated'; rowId: string }
  | { userId: string; kind: 'counts' }
  /*
   * Menu issue 2.17 — sent to every open stream.
   */
  | { kind: 'menu_changed'; branchId: string | null; version: number };

@Injectable()
export class NotificationsStreamBus {
  private readonly subject = new Subject<StreamSignal>();

  get signals(): Observable<StreamSignal> {
    return this.subject.asObservable();
  }

  publish(signals: StreamSignal[]): void {
    for (const signal of signals) this.subject.next(signal);
  }

  /*
   * Inside a transaction: only once it is committed (a rolled back
   * action never reaches the screen).
   */
  publishAfterCommit(
    db: Knex | Knex.Transaction,
    signals: StreamSignal[],
  ): void {
    if (signals.length === 0) return;

    if ('executionPromise' in db) {
      void db.executionPromise.then(
        () => this.publish(signals),
        () => undefined,
      );
      return;
    }

    this.publish(signals);
  }
}
