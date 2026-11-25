import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Knex } from 'knex';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { first, many, S } from '../delivery.db';
import { applyScope, fail, pageOf } from '../ops/ops.common';
import type { Page, PlatformOutboundPort } from '../ops/ops.common';

import type { ListQueueQueryDto } from './dto/plat.dto';
import { effectiveActions, renderAction } from './plat.adapters';
import type { MenuItemPayload } from './plat.adapters';
import type { OutAction, ProviderConfigRow } from './plat.types';
import { PlatSenderService } from './plat-sender.service';

export interface QueueRow {
  id: string;
  provider_id: string;
  branch_id: string | null;
  platform_order_id: string | null;
  external_order_id: string | null;
  action: OutAction;
  payload: Record<string, unknown>;
  status: string;
  attempts: number;
  next_attempt_at: Date;
  claimed_at: Date | null;
  last_http_status: number | null;
  last_error: string | null;
  last_response: string | null;
  dedupe_key: string | null;
  created_at: Date;
  sent_at: Date | null;
  [key: string]: unknown;
}

export interface EnqueueInput {
  provider_id: string;
  branch_id: string | null;
  platform_order_id: string | null;
  external_order_id: string | null;
  action: OutAction;
  payload: Record<string, unknown>;
  dedupe_key: string | null;
  created_by: string | null;
}

const BACKOFF_SECONDS = [10, 30, 120, 600, 1800, 3600];
const RETRYABLE_HTTP = [408, 425, 429];

function cut(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

/*
 * Outbound pushes (accept / reject / ready / dispatched / cancel / menu) with
 * a persistent queue: retry with backoff, dead letter, manual retry/discard.
 * Nothing leaves the server unless the provider adapter is configured AND
 * enabled; otherwise the push is recorded as `skipped`.
 */
@Injectable()
export class PlatOutboundService {
  private readonly logger = new Logger(PlatOutboundService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly sender: PlatSenderService,
  ) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  private async loadConfig(
    providerId: string,
  ): Promise<ProviderConfigRow | null> {
    const row = await first<ProviderConfigRow>(
      this.db
        .from(`${S}.dlvp_provider_configs`)
        .select('*')
        .where({ provider_id: providerId }),
    );

    return row ?? null;
  }

  /* ------------------------------ enqueue ----------------------------- */

  async enqueue(input: EnqueueInput): Promise<string | null> {
    const cfg = await this.loadConfig(input.provider_id);

    if (!cfg) {
      this.logger.log(
        `[${input.provider_id}] ${input.action} ${input.external_order_id ?? ''} (no adapter configured, not sent)`,
      );

      return null;
    }

    const skipped = !cfg.enabled;
    const inserted = await this.db('dlvp_outbound_queue')
      .withSchema(S)
      .insert({
        provider_id: input.provider_id,
        branch_id: input.branch_id,
        platform_order_id: input.platform_order_id,
        external_order_id: input.external_order_id,
        action: input.action,
        payload: JSON.stringify(input.payload),
        status: skipped ? 'skipped' : 'pending',
        last_error: skipped ? 'adapter not enabled' : null,
        dedupe_key: skipped ? null : input.dedupe_key,
        created_by: input.created_by,
      })
      .onConflict()
      .ignore()
      .returning<{ id: string }[]>('id');

    return inserted[0]?.id ?? null;
  }

  /* called by the D1 port (fire and forget, never throws) */
  async enqueueByCode(
    providerCode: string,
    externalOrderId: string,
    action: OutAction,
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      const provider = await first<{ id: string }>(
        this.db
          .from(`${S}.dlv_providers`)
          .select('id')
          .whereRaw('lower(code) = ?', [providerCode.toLowerCase()]),
      );

      if (!provider) {
        this.logger.log(
          `[${providerCode}] ${action} ${externalOrderId} (unknown provider code, not sent)`,
        );

        return;
      }

      const order = await first<{ id: string; branch_id: string }>(
        this.db
          .from(`${S}.dlv_platform_orders`)
          .select('id', 'branch_id')
          .where({
            provider_id: provider.id,
            external_order_id: externalOrderId,
          }),
      );

      await this.enqueue({
        provider_id: provider.id,
        branch_id: order?.branch_id ?? null,
        platform_order_id: order?.id ?? null,
        external_order_id: externalOrderId,
        action,
        payload,
        dedupe_key: `${action}:${externalOrderId}`,
        created_by: null,
      });
    } catch (error) {
      this.logger.warn(
        `Could not queue ${action} for ${externalOrderId}: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  }

  /* ------------------------------ worker ----------------------------- */

  async processDue(limit = 10): Promise<number> {
    await this.db('dlvp_outbound_queue')
      .withSchema(S)
      .where({ status: 'sending' })
      .where('claimed_at', '<', new Date(Date.now() - 120000))
      .update({ status: 'pending' });

    const due = await many<{ id: string }>(
      this.db
        .from(`${S}.dlvp_outbound_queue`)
        .select('id')
        .where({ status: 'pending' })
        .where('next_attempt_at', '<=', new Date())
        .orderBy('created_at')
        .limit(limit),
    );
    let done = 0;

    for (const item of due) {
      const claimed = await this.db('dlvp_outbound_queue')
        .withSchema(S)
        .where({ id: item.id, status: 'pending' })
        .update({
          status: 'sending',
          claimed_at: new Date(),
          attempts: this.db.raw('attempts + 1'),
        })
        .returning<QueueRow[]>('*');

      if (claimed.length === 0) continue;

      await this.deliver(claimed[0]);
      done += 1;
    }

    return done;
  }

  private async storeId(row: QueueRow): Promise<string> {
    if (row.platform_order_id) {
      const order = await first<{ external_store_id: string | null }>(
        this.db
          .from(`${S}.dlv_platform_orders`)
          .select('external_store_id')
          .where({ id: row.platform_order_id }),
      );

      if (order?.external_store_id) return order.external_store_id;
    }

    const branchId =
      row.branch_id ??
      (typeof row.payload.branch_id === 'string'
        ? row.payload.branch_id
        : null);

    if (!branchId) return '';

    const link = await first<{ external_store_id: string | null }>(
      this.db
        .from(`${S}.dlv_provider_branches`)
        .select('external_store_id')
        .where({ provider_id: row.provider_id, branch_id: branchId }),
    );

    return link?.external_store_id ?? '';
  }

  private async finish(
    row: QueueRow,
    status: 'sent' | 'skipped' | 'dead_letter',
    extra: Record<string, unknown>,
  ): Promise<void> {
    await this.db('dlvp_outbound_queue')
      .withSchema(S)
      .where({ id: row.id })
      .update({
        status,
        claimed_at: null,
        ...(status === 'sent' ? { sent_at: new Date() } : {}),
        ...extra,
      });

    if (status === 'dead_letter') await this.dropSyncState(row.id);
  }

  private async dropSyncState(queueId: string): Promise<void> {
    await this.db('dlvp_menu_sync_state')
      .withSchema(S)
      .where({ queue_id: queueId })
      .delete();
  }

  private async deliver(row: QueueRow): Promise<void> {
    const cfg = await this.loadConfig(row.provider_id);

    if (!cfg || !cfg.enabled) {
      await this.finish(row, 'skipped', { last_error: 'adapter not enabled' });

      return;
    }

    const spec = effectiveActions(cfg.adapter, cfg.endpoints)[row.action];

    if (!spec) {
      await this.finish(row, 'dead_letter', {
        last_error: `no endpoint configured for ${row.action}`,
      });

      return;
    }

    try {
      const items = Array.isArray(row.payload.items)
        ? (row.payload.items as MenuItemPayload[])
        : [];
      const prep = typeof row.payload.prep === 'number' ? row.payload.prep : 0;
      const reason =
        typeof row.payload.reason === 'string' ? row.payload.reason : '';
      const request = renderAction(
        spec,
        {
          order_id: row.external_order_id ?? '',
          store_id: await this.storeId(row),
          reason,
          prep,
          now: new Date().toISOString(),
        },
        items,
      );
      const response = await this.sender.send(cfg, {
        method: request.method,
        path: request.path,
        body: request.body,
      });
      const summary = {
        last_http_status: response.status,
        last_response: cut(response.body, 1000),
      };

      if (response.status >= 200 && response.status < 300) {
        await this.finish(row, 'sent', { ...summary, last_error: null });

        return;
      }

      const retryable =
        response.status >= 500 || RETRYABLE_HTTP.includes(response.status);

      await this.onFailure(
        row,
        cfg,
        `HTTP ${response.status}`,
        retryable,
        summary,
      );
    } catch (error) {
      await this.onFailure(
        row,
        cfg,
        error instanceof Error ? error.message : 'send failed',
        true,
        {},
      );
    }
  }

  private async onFailure(
    row: QueueRow,
    cfg: ProviderConfigRow,
    message: string,
    retryable: boolean,
    extra: Record<string, unknown>,
  ): Promise<void> {
    const text = cut(message, 500);

    if (!retryable || row.attempts > cfg.max_retries) {
      this.logger.warn(
        `Outbound ${row.action} ${row.external_order_id ?? ''} moved to dead letter: ${text}`,
      );
      await this.finish(row, 'dead_letter', { ...extra, last_error: text });

      return;
    }

    const wait =
      BACKOFF_SECONDS[Math.min(row.attempts - 1, BACKOFF_SECONDS.length - 1)];

    await this.db('dlvp_outbound_queue')
      .withSchema(S)
      .where({ id: row.id })
      .update({
        ...extra,
        status: 'pending',
        claimed_at: null,
        last_error: text,
        next_attempt_at: new Date(Date.now() + wait * 1000),
      });
  }

  /* ------------------------------ reads / actions ----------------------------- */

  async list(
    query: ListQueueQueryDto,
    scope: DataScope,
  ): Promise<Page<QueueRow>> {
    const { page, limit, offset } = pageOf(query.page, query.limit);
    const base = this.db.from(`${S}.dlvp_outbound_queue as q`);

    applyScope(base, scope, 'q.branch_id');
    if (query.provider_id) void base.where('q.provider_id', query.provider_id);
    if (query.status) void base.where('q.status', query.status);
    if (query.action) void base.where('q.action', query.action);

    const total = await first<{ count: string }>(
      base.clone().count('q.id as count'),
    );
    const items = await many<QueueRow>(
      base
        .clone()
        .select('q.*')
        .orderBy('q.created_at', 'desc')
        .limit(limit)
        .offset(offset),
    );

    return { items, total: Number(total?.count ?? 0), page, limit };
  }

  async stats(): Promise<Record<string, number>> {
    const rows = await many<{ status: string; n: string }>(
      this.db
        .from(`${S}.dlvp_outbound_queue`)
        .select('status')
        .count('id as n')
        .groupBy('status'),
    );

    return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  }

  async get(id: string): Promise<QueueRow> {
    const row = await first<QueueRow>(
      this.db.from(`${S}.dlvp_outbound_queue`).select('*').where({ id }),
    );

    if (!row) {
      throw new NotFoundException({
        code: 'DLV_PLAT_QUEUE_ITEM_NOT_FOUND',
        message: 'Queue item was not found.',
      });
    }

    return row;
  }

  async retry(id: string): Promise<QueueRow> {
    const row = await this.get(id);

    if (!['dead_letter', 'skipped', 'discarded'].includes(row.status)) {
      fail(
        'DLV_PLAT_QUEUE_INVALID_STATE',
        `A ${row.status} item cannot be retried.`,
      );
    }

    try {
      await this.db('dlvp_outbound_queue')
        .withSchema(S)
        .where({ id })
        .update({
          status: 'pending',
          attempts: 0,
          next_attempt_at: new Date(),
          last_error: null,
          dedupe_key:
            row.dedupe_key ??
            (row.external_order_id
              ? `${row.action}:${row.external_order_id}`
              : null),
        });
    } catch (error) {
      if ((error as { code?: unknown }).code === '23505') {
        return fail(
          'DLV_PLAT_QUEUE_DUPLICATE',
          'The same push is already pending or was already sent.',
        );
      }

      throw error;
    }

    return this.get(id);
  }

  async discard(id: string): Promise<QueueRow> {
    const row = await this.get(id);

    if (!['pending', 'dead_letter', 'skipped'].includes(row.status)) {
      fail(
        'DLV_PLAT_QUEUE_INVALID_STATE',
        `A ${row.status} item cannot be discarded.`,
      );
    }

    await this.db('dlvp_outbound_queue')
      .withSchema(S)
      .where({ id })
      .update({ status: 'discarded', dedupe_key: null });
    await this.dropSyncState(id);

    return this.get(id);
  }
}

/*
 * The D1 outbound port, now backed by the queue. Methods return at once; the
 * HTTP call happens in the worker, so a slow platform never blocks a cashier.
 */
@Injectable()
export class HttpPlatformOutbound implements PlatformOutboundPort {
  constructor(private readonly queue: PlatOutboundService) {}

  accepted(providerCode: string, externalOrderId: string, prep: number): void {
    void this.queue.enqueueByCode(providerCode, externalOrderId, 'accept', {
      prep,
    });
  }

  rejected(
    providerCode: string,
    externalOrderId: string,
    reason: string,
  ): void {
    void this.queue.enqueueByCode(providerCode, externalOrderId, 'reject', {
      reason,
    });
  }

  cancelled(
    providerCode: string,
    externalOrderId: string,
    reason: string,
  ): void {
    void this.queue.enqueueByCode(providerCode, externalOrderId, 'cancel', {
      reason,
    });
  }

  ready(providerCode: string, externalOrderId: string): void {
    void this.queue.enqueueByCode(providerCode, externalOrderId, 'ready', {});
  }

  dispatched(providerCode: string, externalOrderId: string): void {
    void this.queue.enqueueByCode(
      providerCode,
      externalOrderId,
      'dispatched',
      {},
    );
  }
}
