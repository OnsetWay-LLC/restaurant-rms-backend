import { Injectable, NotFoundException } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { CommissionsService } from '../commissions/commissions.service';
import type { CreateCommissionRuleDto } from '../commissions/dto/commission.dto';
import { first, many, S } from '../delivery.db';
import { fail } from '../ops/ops.common';

import type {
  CommissionRuleInstallDto,
  PreviewNormalizeDto,
  TestConnectionDto,
  UpsertAdapterConfigDto,
} from './dto/plat.dto';
import {
  defaultActions,
  defaultPathMap,
  defaultVerify,
  effectiveActions,
  mergeMap,
  normalizeEvent,
} from './plat.adapters';
import type { NormalizedEvent } from './plat.adapters';
import { OUT_ACTIONS } from './plat.types';
import type {
  ActionSpecs,
  AdapterCode,
  PathMap,
  ProviderConfigRow,
} from './plat.types';
import { PlatSenderService } from './plat-sender.service';

export interface ConfigReadiness {
  ready: boolean;
  missing: string[];
}

export interface ConfigView extends ProviderConfigRow {
  provider_code: string;
  provider_name: string;
  credentials: { api_key_set: boolean; webhook_secret_set: boolean };
  effective_path_map: PathMap;
  effective_endpoints: ActionSpecs;
  readiness: ConfigReadiness;
  webhook_path: string;
}

export interface AdapterDefaults {
  adapter: AdapterCode;
  verify_mode: string;
  signature_header: string;
  path_map: PathMap;
  endpoints: ActionSpecs;
  note: string;
}

interface ProviderLite {
  id: string;
  code: string;
  name: string;
  archived_at: Date | null;
  api_key_encrypted: string | null;
  webhook_secret_encrypted: string | null;
}

const MAP_STRING_KEYS = [
  'event_type',
  'order_root',
  'id',
  'store_id',
  'placed_at',
  'order_type',
  'collection',
  'customer_phone',
  'items',
  'item_code',
  'item_name',
  'item_qty',
  'item_price',
  'tax',
  'delivery_fee',
  'discount',
  'promo_code',
  'reason',
  'party',
  'status',
  'rating_order',
  'rating_comment',
  'rating_items',
  'rating_item_code',
  'rating_item_name',
  'rating_item_stars',
  'rating_item_comment',
];
const MAP_LIST_KEYS = [
  'pickup_values',
  'restaurant_collects_values',
  'provider_collects_values',
  'customer_name',
  'address',
];
const MAP_RECORD_KEYS = ['event_map', 'status_map'];

const STATEMENT_PRESET: Record<string, Record<string, string>> = {
  talabat: {
    external_order_id: 'Order ID',
    line_date: 'Order Date',
    line_type: 'Type',
    gross_amount: 'Order Value',
    commission_amount: 'Commission',
    commission_tax: 'VAT on Commission',
    promo_amount: 'Vendor Discount',
    fee_amount: 'Other Fees',
    net_amount: 'Net Amount',
  },
  careem: {
    external_order_id: 'Order Id',
    line_date: 'Date',
    line_type: 'Type',
    gross_amount: 'Gross Amount',
    commission_amount: 'Commission',
    commission_tax: 'Commission VAT',
    promo_amount: 'Promotion',
    fee_amount: 'Fees',
    net_amount: 'Net Payout',
  },
  custom_aggregator_1: {
    external_order_id: 'order_id',
    line_date: 'date',
    line_type: 'type',
    gross_amount: 'gross',
    commission_amount: 'commission',
    commission_tax: 'commission_tax',
    promo_amount: 'promo',
    fee_amount: 'fees',
    net_amount: 'net',
  },
  generic: {
    external_order_id: 'order_id',
    line_date: 'date',
    line_type: 'type',
    gross_amount: 'gross',
    commission_amount: 'commission',
    commission_tax: 'commission_tax',
    promo_amount: 'promo',
    fee_amount: 'fees',
    net_amount: 'net',
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertPathMap(map: PathMap): void {
  for (const [key, value] of Object.entries(map)) {
    const ok =
      (MAP_STRING_KEYS.includes(key) && typeof value === 'string') ||
      (MAP_LIST_KEYS.includes(key) &&
        Array.isArray(value) &&
        (value as unknown[]).every((v) => typeof v === 'string')) ||
      (MAP_RECORD_KEYS.includes(key) &&
        isRecord(value) &&
        Object.values(value).every((v) => typeof v === 'string'));

    if (!ok) {
      fail(
        'DLV_PLAT_PATH_MAP_INVALID',
        `path_map.${key} is not allowed or has the wrong type.`,
        { key },
      );
    }
  }
}

function assertEndpoints(endpoints: ActionSpecs): void {
  for (const [key, spec] of Object.entries(endpoints)) {
    if (!(OUT_ACTIONS as readonly string[]).includes(key)) {
      fail('DLV_PLAT_ENDPOINT_INVALID', `Unknown action ${key}.`, { key });
    }

    const value: unknown = spec;

    if (
      !isRecord(value) ||
      !['POST', 'PUT', 'PATCH'].includes(String(value.method)) ||
      typeof value.path !== 'string' ||
      !value.path.startsWith('/') ||
      !isRecord(value.body)
    ) {
      fail(
        'DLV_PLAT_ENDPOINT_INVALID',
        `endpoints.${key} needs method (POST/PUT/PATCH), path starting with / and a body object.`,
        { key },
      );
    }
  }
}

@Injectable()
export class PlatConfigService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly sender: PlatSenderService,
    private readonly commissions: CommissionsService,
  ) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  async loadRow(providerId: string): Promise<ProviderConfigRow | null> {
    const row = await first<ProviderConfigRow>(
      this.db
        .from(`${S}.dlvp_provider_configs`)
        .select('*')
        .where({ provider_id: providerId }),
    );

    return row ?? null;
  }

  private async provider(providerId: string): Promise<ProviderLite> {
    const row = await first<ProviderLite>(
      this.db
        .from(`${S}.dlv_providers`)
        .select(
          'id',
          'code',
          'name',
          'archived_at',
          'api_key_encrypted',
          'webhook_secret_encrypted',
        )
        .where({ id: providerId }),
    );

    if (!row) {
      throw new NotFoundException({
        code: 'DLV_PROVIDER_NOT_FOUND',
        message: 'Provider was not found.',
      });
    }

    return row;
  }

  private view(row: ProviderConfigRow, provider: ProviderLite): ConfigView {
    const missing: string[] = [];

    if (!row.base_url) missing.push('base_url');

    if (row.auth_mode !== 'none' && !provider.api_key_encrypted)
      missing.push('provider api_key');

    if (row.auth_mode === 'oauth_client_credentials') {
      if (!row.token_url) missing.push('token_url');
      if (!row.client_id) missing.push('client_id');
    }

    if (row.auth_mode === 'basic' && !row.client_id) missing.push('client_id');

    if (!provider.webhook_secret_encrypted)
      missing.push('provider webhook_secret');

    return {
      ...row,
      provider_code: provider.code,
      provider_name: provider.name,
      credentials: {
        api_key_set: provider.api_key_encrypted !== null,
        webhook_secret_set: provider.webhook_secret_encrypted !== null,
      },
      effective_path_map: mergeMap(defaultPathMap(row.adapter), row.path_map),
      effective_endpoints: effectiveActions(row.adapter, row.endpoints),
      readiness: { ready: missing.length === 0, missing },
      webhook_path: `/api/v1/delivery/webhooks/${row.provider_id}`,
    };
  }

  async list(): Promise<ConfigView[]> {
    const rows = await many<ProviderConfigRow>(
      this.db
        .from(`${S}.dlvp_provider_configs`)
        .select('*')
        .orderBy('created_at'),
    );
    const out: ConfigView[] = [];

    for (const row of rows)
      out.push(this.view(row, await this.provider(row.provider_id)));

    return out;
  }

  async get(providerId: string): Promise<ConfigView> {
    const provider = await this.provider(providerId);
    const row = await this.loadRow(providerId);

    if (!row) {
      throw new NotFoundException({
        code: 'DLV_PLAT_CONFIG_NOT_FOUND',
        message: 'This provider has no adapter configuration yet.',
      });
    }

    return this.view(row, provider);
  }

  defaults(adapter: AdapterCode): AdapterDefaults {
    const verify = defaultVerify(adapter);

    return {
      adapter,
      verify_mode: verify.mode,
      signature_header: verify.header,
      path_map: defaultPathMap(adapter),
      endpoints: defaultActions(adapter),
      note:
        adapter === 'generic' || adapter === 'custom_aggregator_1'
          ? 'Documented generic shape; edit path_map and endpoints to match the aggregator.'
          : 'Best-effort defaults, not verified against the live partner API. Use preview-normalize with a real sample payload and override path_map / endpoints.',
    };
  }

  async upsert(
    providerId: string,
    dto: UpsertAdapterConfigDto,
    userId: string,
  ): Promise<ConfigView> {
    const provider = await this.provider(providerId);

    if (provider.archived_at)
      fail('DLV_PROVIDER_ARCHIVED', 'The provider is archived.');

    if (dto.path_map) assertPathMap(dto.path_map);
    if (dto.endpoints) assertEndpoints(dto.endpoints);

    const existing = await this.loadRow(providerId);
    const fields: Record<string, unknown> = {
      ...(dto.adapter !== undefined ? { adapter: dto.adapter } : {}),
      ...(dto.display_name !== undefined
        ? { display_name: dto.display_name }
        : {}),
      ...(dto.environment !== undefined
        ? { environment: dto.environment }
        : {}),
      ...(dto.base_url !== undefined ? { base_url: dto.base_url } : {}),
      ...(dto.auth_mode !== undefined ? { auth_mode: dto.auth_mode } : {}),
      ...(dto.api_key_header_name !== undefined
        ? { api_key_header_name: dto.api_key_header_name }
        : {}),
      ...(dto.token_url !== undefined ? { token_url: dto.token_url } : {}),
      ...(dto.client_id !== undefined ? { client_id: dto.client_id } : {}),
      ...(dto.verify_mode !== undefined
        ? { verify_mode: dto.verify_mode }
        : {}),
      ...(dto.signature_header !== undefined
        ? { signature_header: dto.signature_header.toLowerCase() }
        : {}),
      ...(dto.event_id_path !== undefined
        ? { event_id_path: dto.event_id_path }
        : {}),
      ...(dto.path_map !== undefined
        ? { path_map: JSON.stringify(dto.path_map) }
        : {}),
      ...(dto.endpoints !== undefined
        ? { endpoints: JSON.stringify(dto.endpoints) }
        : {}),
      ...(dto.timeout_ms !== undefined ? { timeout_ms: dto.timeout_ms } : {}),
      ...(dto.max_retries !== undefined
        ? { max_retries: dto.max_retries }
        : {}),
      ...(dto.menu_sync_enabled !== undefined
        ? { menu_sync_enabled: dto.menu_sync_enabled }
        : {}),
      ...(dto.menu_sync_interval_minutes !== undefined
        ? { menu_sync_interval_minutes: dto.menu_sync_interval_minutes }
        : {}),
    };

    if (!existing) {
      const adapter: AdapterCode | undefined = dto.adapter;

      if (!adapter) {
        return fail(
          'DLV_PLAT_ADAPTER_REQUIRED',
          'adapter is required for the first configuration.',
        );
      }

      const verify = defaultVerify(adapter);

      await this.db('dlvp_provider_configs')
        .withSchema(S)
        .insert({
          provider_id: providerId,
          verify_mode: verify.mode,
          signature_header: verify.header,
          ...fields,
          enabled: false,
          updated_by: userId,
        });
    } else {
      // the adapter family may change; the switch to disabled keeps nothing half-live
      await this.db('dlvp_provider_configs')
        .withSchema(S)
        .where({ provider_id: providerId })
        .update({
          ...fields,
          ...(dto.adapter !== undefined && dto.adapter !== existing.adapter
            ? { enabled: false }
            : {}),
          updated_by: userId,
          updated_at: new Date(),
        });
    }

    this.sender.clearToken(providerId);

    return this.get(providerId);
  }

  async setEnabled(
    providerId: string,
    enabled: boolean,
    userId: string,
  ): Promise<ConfigView> {
    const current = await this.get(providerId);

    if (enabled && !current.readiness.ready) {
      fail(
        'DLV_PLAT_NOT_CONFIGURED',
        'The adapter cannot be enabled before it is configured.',
        {
          missing: current.readiness.missing,
        },
      );
    }

    await this.db('dlvp_provider_configs')
      .withSchema(S)
      .where({ provider_id: providerId })
      .update({ enabled, updated_by: userId, updated_at: new Date() });

    return this.get(providerId);
  }

  async testConnection(
    providerId: string,
    dto: TestConnectionDto,
  ): Promise<{ ok: boolean; http_status: number | null; message: string }> {
    const view = await this.get(providerId);

    if (!view.readiness.ready) {
      fail(
        'DLV_PLAT_NOT_CONFIGURED',
        'Complete the configuration before testing.',
        {
          missing: view.readiness.missing,
        },
      );
    }

    let ok = false;
    let status: number | null = null;
    let message: string;

    try {
      const response = await this.sender.send(view, {
        method: 'GET',
        path: dto.path ?? '/',
      });

      status = response.status;
      // 2xx, or 404/405 on a bare path, proves the host answered and the credentials passed auth
      ok =
        response.status < 400 ||
        response.status === 404 ||
        response.status === 405;
      message = ok
        ? `Reached the platform (HTTP ${response.status}).`
        : `The platform answered HTTP ${response.status}.`;
    } catch (error) {
      message =
        error instanceof Error
          ? error.message.slice(0, 250)
          : 'Connection failed.';
    }

    await this.db('dlvp_provider_configs')
      .withSchema(S)
      .where({ provider_id: providerId })
      .update({
        last_test_at: new Date(),
        last_test_ok: ok,
        last_test_message: message,
      });

    return { ok, http_status: status, message };
  }

  /* dry run: how the stored path map reads a sample payload; nothing is saved */
  async previewNormalize(
    providerId: string,
    dto: PreviewNormalizeDto,
  ): Promise<NormalizedEvent> {
    const view = await this.get(providerId);

    return normalizeEvent(dto.payload, view.effective_path_map);
  }

  async installStatementTemplate(providerId: string, userId: string) {
    const view = await this.get(providerId);
    const name = `${view.adapter} default`;
    const hasDefault = await first<{ id: string }>(
      this.db
        .from(`${S}.dlv_statement_templates`)
        .select('id')
        .where({ provider_id: providerId, is_default: true }),
    );

    await this.db('dlv_statement_templates')
      .withSchema(S)
      .insert({
        provider_id: providerId,
        name,
        delimiter: ',',
        column_map: JSON.stringify(STATEMENT_PRESET[view.adapter]),
        is_default: !hasDefault,
        created_by: userId,
      })
      .onConflict(['provider_id', 'name'])
      .ignore();

    return {
      template: await first<Record<string, unknown>>(
        this.db
          .from(`${S}.dlv_statement_templates`)
          .select('*')
          .where({ provider_id: providerId, name }),
      ),
      note: 'Column headers are a starting point: edit them to the headers of the real statement file.',
    };
  }

  async installCommissionRule(
    providerId: string,
    dto: CommissionRuleInstallDto,
    userId: string,
  ) {
    const view = await this.get(providerId);
    const rule: CreateCommissionRuleDto = {
      name: `${view.display_name ?? view.provider_name} commission`,
      scope_type: 'provider',
      calc_type: 'percentage',
      rate_percent: dto.rate_percent,
      commission_base: dto.commission_base ?? 'net_before_tax',
      effective_from: dto.effective_from,
    };

    return this.commissions.createRule(providerId, rule, userId);
  }
}
