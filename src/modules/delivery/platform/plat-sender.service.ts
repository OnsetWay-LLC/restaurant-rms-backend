import { Inject, Injectable } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { first, S } from '../delivery.db';
import { decryptSecret } from '../delivery.helpers';

import type { ProviderConfigRow } from './plat.types';

/*
 * The only way the platform adapters reach the network. Default: Node global
 * fetch with a timeout. Tests can bind another PlatHttpClient to PLAT_HTTP.
 */
export const PLAT_HTTP = Symbol('DLV_PLAT_HTTP');

export interface PlatHttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeout_ms: number;
}

export interface PlatHttpResponse {
  status: number;
  body: string;
}

export interface PlatHttpClient {
  /* rejects on network errors and timeouts; resolves for ANY http status */
  request(req: PlatHttpRequest): Promise<PlatHttpResponse>;
}

@Injectable()
export class FetchPlatHttpClient implements PlatHttpClient {
  async request(req: PlatHttpRequest): Promise<PlatHttpResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, req.timeout_ms);

    try {
      const response = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: controller.signal,
      });
      const body = await response.text();

      return { status: response.status, body };
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface SendSpec {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  path: string;
  body?: Record<string, unknown>;
}

interface CachedToken {
  token: string;
  expires: number;
}

@Injectable()
export class PlatSenderService {
  private readonly tokens = new Map<string, CachedToken>();

  constructor(
    private readonly databaseService: DatabaseService,
    @Inject(PLAT_HTTP) private readonly http: PlatHttpClient,
  ) {}

  /* the provider API key / client secret (decrypted in memory only) */
  async secretOf(providerId: string): Promise<string | null> {
    const row = await first<{ api_key_encrypted: string | null }>(
      this.databaseService
        .getConnection()
        .from(`${S}.dlv_providers`)
        .select('api_key_encrypted')
        .where({ id: providerId }),
    );

    return row?.api_key_encrypted ? decryptSecret(row.api_key_encrypted) : null;
  }

  clearToken(providerId: string): void {
    this.tokens.delete(providerId);
  }

  private async bearerToken(
    cfg: ProviderConfigRow,
    secret: string | null,
  ): Promise<string> {
    const cached = this.tokens.get(cfg.provider_id);

    if (cached && cached.expires > Date.now() + 30000) return cached.token;

    if (!cfg.token_url || !cfg.client_id || !secret) {
      throw new Error(
        'OAuth settings are incomplete (token_url, client_id, api key).',
      );
    }

    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: cfg.client_id,
      client_secret: secret,
    });
    const response = await this.http.request({
      method: 'POST',
      url: cfg.token_url,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
      timeout_ms: cfg.timeout_ms,
    });

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Token request failed with HTTP ${response.status}.`);
    }

    const parsed = JSON.parse(response.body) as {
      access_token?: unknown;
      expires_in?: unknown;
    };

    if (typeof parsed.access_token !== 'string') {
      throw new Error('Token response has no access_token.');
    }

    const ttl = typeof parsed.expires_in === 'number' ? parsed.expires_in : 300;

    this.tokens.set(cfg.provider_id, {
      token: parsed.access_token,
      expires: Date.now() + ttl * 1000,
    });

    return parsed.access_token;
  }

  private async authHeaders(
    cfg: ProviderConfigRow,
    secret: string | null,
  ): Promise<Record<string, string>> {
    if (cfg.auth_mode === 'none') return {};

    if (!secret) throw new Error('The provider API key is not set.');

    if (cfg.auth_mode === 'bearer')
      return { authorization: `Bearer ${secret}` };

    if (cfg.auth_mode === 'api_key_header') {
      return {
        [(cfg.api_key_header_name ?? 'x-api-key').toLowerCase()]: secret,
      };
    }

    if (cfg.auth_mode === 'basic') {
      const raw = `${cfg.client_id ?? ''}:${secret}`;

      return {
        authorization: `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`,
      };
    }

    return { authorization: `Bearer ${await this.bearerToken(cfg, secret)}` };
  }

  /* resolves for any HTTP status; throws on network error / timeout / bad setup */
  async send(
    cfg: ProviderConfigRow,
    spec: SendSpec,
  ): Promise<PlatHttpResponse> {
    if (!cfg.base_url) throw new Error('base_url is not set.');

    const secret = await this.secretOf(cfg.provider_id);
    const url = `${cfg.base_url.replace(/\/+$/, '')}${spec.path}`;
    const attempt = async (): Promise<PlatHttpResponse> =>
      this.http.request({
        method: spec.method,
        url,
        headers: {
          accept: 'application/json',
          ...(spec.body ? { 'content-type': 'application/json' } : {}),
          ...(await this.authHeaders(cfg, secret)),
        },
        body: spec.body ? JSON.stringify(spec.body) : undefined,
        timeout_ms: cfg.timeout_ms,
      });
    const response = await attempt();

    if (
      response.status === 401 &&
      cfg.auth_mode === 'oauth_client_credentials'
    ) {
      this.clearToken(cfg.provider_id);

      return attempt();
    }

    return response;
  }
}
