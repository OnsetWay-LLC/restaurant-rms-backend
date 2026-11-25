import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type { OrderEventRow } from './orders.types';

const APP = 'app';

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value ?? null);
  }

  if (Array.isArray(value)) {
    return `[${value.map((v) => canonical(v)).join(',')}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
    .join(',')}}`;
}

export function eventHash(parts: {
  prevHash: string | null;
  seq: number;
  type: string;
  lineId: string | null;
  payload: unknown;
  reason: string | null;
  actor: string;
  at: string;
}): string {
  return createHash('sha256')
    .update(
      [
        parts.prevHash ?? '',
        String(parts.seq),
        parts.type,
        parts.lineId ?? '',
        canonical(parts.payload),
        parts.reason ?? '',
        parts.actor,
        parts.at,
      ].join('|'),
    )
    .digest('hex');
}

/*
 * B12 — the cart trail: every change to an order is appended here with who,
 * when and why, chained by hash so any edit or gap is detectable. Callers
 * hold the order row lock (FOR UPDATE), which serializes the chain.
 */
@Injectable()
export class OrderEventsService {
  constructor(private readonly databaseService: DatabaseService) {}

  async append(
    trx: Knex.Transaction,
    orderId: string,
    type: string,
    actorUserId: string,
    payload: unknown,
    options: { reason?: string | null; lineId?: string | null } = {},
  ): Promise<void> {
    const last = await trx('pos_order_events')
      .withSchema(APP)
      .where({ order_id: orderId })
      .orderBy('seq', 'desc')
      .select<{ seq: number; hash: string }[]>('seq', 'hash')
      .first();

    const seq = (last?.seq ?? 0) + 1;
    const at = new Date().toISOString();
    const reason = options.reason ?? null;
    const lineId = options.lineId ?? null;
    const hash = eventHash({
      prevHash: last?.hash ?? null,
      seq,
      type,
      lineId,
      payload,
      reason,
      actor: actorUserId,
      at,
    });

    await trx('pos_order_events')
      .withSchema(APP)
      .insert({
        order_id: orderId,
        seq,
        event_type: type,
        line_id: lineId,
        payload: JSON.stringify(payload ?? null),
        reason,
        actor_user_id: actorUserId,
        prev_hash: last?.hash ?? null,
        hash,
        created_at: at,
      });
  }

  async list(orderId: string): Promise<OrderEventRow[]> {
    return this.databaseService
      .getConnection()('pos_order_events')
      .withSchema(APP)
      .where({ order_id: orderId })
      .orderBy('seq', 'asc')
      .select<OrderEventRow[]>('*');
  }

  async verify(orderId: string) {
    const events = await this.list(orderId);
    let prev: string | null = null;
    let expectedSeq = 1;

    for (const event of events) {
      const recomputed = eventHash({
        prevHash: prev,
        seq: event.seq,
        type: event.event_type,
        lineId: event.line_id,
        payload: event.payload,
        reason: event.reason,
        actor: event.actor_user_id,
        at: event.created_at.toISOString(),
      });

      if (
        event.seq !== expectedSeq ||
        event.prev_hash !== prev ||
        event.hash !== recomputed
      ) {
        return {
          valid: false,
          events: events.length,
          broken_at_seq: event.seq,
        };
      }

      prev = event.hash;
      expectedSeq += 1;
    }

    return { valid: true, events: events.length, broken_at_seq: null };
  }
}
