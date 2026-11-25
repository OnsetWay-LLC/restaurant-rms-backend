import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { first, S } from '../delivery.db';

import {
  defaultPathMap,
  getPath,
  mergeMap,
  normalizeEvent,
  verifySignature,
} from './plat.adapters';
import type { NormalizedEvent } from './plat.adapters';
import type { ProviderConfigRow } from './plat.types';
import { PlatRatingsService } from './plat-ratings.service';

export interface InboundCheck {
  /* adapter = the provider has an ENABLED adapter configuration; legacy = D1 generic path */
  mode: 'adapter' | 'legacy';
  valid: boolean;
  event_key: string | null;
}

type Headers = Record<string, string | string[] | undefined>;

/*
 * What DlvPlatformOrdersService asks of the adapters: how to verify a
 * webhook, how to read a payload, and what to do with the event types that
 * are not "created" / "cancelled" (platform status, ratings).
 */
@Injectable()
export class PlatAdaptersService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly ratings: PlatRatingsService,
  ) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  private async enabledConfig(
    providerId: string,
  ): Promise<ProviderConfigRow | null> {
    const row = await first<ProviderConfigRow>(
      this.db
        .from(`${S}.dlvp_provider_configs`)
        .select('*')
        .where({ provider_id: providerId, enabled: true }),
    );

    return row ?? null;
  }

  async verifyInbound(
    providerId: string,
    secret: string,
    rawText: string,
    headers: Headers,
    body: Record<string, unknown>,
  ): Promise<InboundCheck> {
    const cfg = await this.enabledConfig(providerId);

    if (!cfg) return { mode: 'legacy', valid: false, event_key: null };

    const raw = headers[cfg.signature_header.toLowerCase()];
    const given = Array.isArray(raw) ? raw[0] : raw;
    const key = cfg.event_id_path
      ? getPath(body, cfg.event_id_path)
      : undefined;

    return {
      mode: 'adapter',
      valid: verifySignature(cfg.verify_mode, secret, rawText, given),
      event_key:
        typeof key === 'string' || typeof key === 'number' ? String(key) : null,
    };
  }

  /* null = no enabled adapter: the caller uses the D1 generic reader */
  async normalizeFor(
    providerId: string,
    payload: Record<string, unknown>,
  ): Promise<NormalizedEvent | null> {
    const cfg = await this.enabledConfig(providerId);

    if (!cfg) return null;

    return normalizeEvent(
      payload,
      mergeMap(defaultPathMap(cfg.adapter), cfg.path_map),
    );
  }

  async handleExtra(
    providerId: string,
    event: NormalizedEvent,
  ): Promise<Record<string, unknown>> {
    if (event.type === 'order.status' && event.external_order_id) {
      const updated = await this.db('dlv_platform_orders')
        .withSchema(S)
        .where({
          provider_id: providerId,
          external_order_id: event.external_order_id,
        })
        .update({
          platform_status: (event.status ?? 'unknown').slice(0, 40),
          platform_status_at: new Date(),
        });

      return { platform_status: event.status, updated };
    }

    if (
      event.type === 'order.rated' &&
      event.external_order_id &&
      event.rating
    ) {
      return {
        rating: await this.ratings.ingest(
          providerId,
          event.external_order_id,
          event.rating,
          null,
        ),
      };
    }

    return { ignored: event.type };
  }
}
