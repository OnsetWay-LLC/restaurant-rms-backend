import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { decryptJson } from '../common/pay-crypto';
import { asRecord, str, truncate } from '../common/pay-util';
import { APP, errorMessage } from '../payments.constants';

import { CNX_HTTP } from './cnx-http';
import type { CnxHttpClient, CnxHttpResponse } from './cnx-http';
import { applyMapping, renderPath, renderTemplate } from './cnx-mapping';
import { assertUrlAllowed } from './cnx-ssrf';
import { CnxConnectorsService } from './cnx-connectors.service';
import type {
  ConnectorCallResult,
  ConnectorRow,
  EndpointRow,
  RequestLogRow,
} from './cnx.types';

const LOG_LIMIT = 8000;
const RETRY_STATUSES = [429, 500, 502, 503, 504];
const RETRY_CAP_MS = 10000;
const SECRET_KEY = /pass|secret|token|key|authorization|cookie|signature/i;
const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
]);

interface CallOptions {
  trigger: 'test' | 'api' | 'system';
  userId: string | null;
  dryRun?: boolean;
  correlationId?: string | null;
}

interface OAuthToken {
  token: string;
  expires_at: number;
}

interface PreparedRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  logUrl: string;
  headers: Record<string, string>;
  body: unknown;
}

function maskValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[deep]';

  if (Array.isArray(value)) return value.map((v) => maskValue(v, depth + 1));

  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};

    for (const [key, v] of Object.entries(value)) {
      out[key] = SECRET_KEY.test(key) ? '••••' : maskValue(v, depth + 1);
    }

    return out;
  }

  return value;
}

function maskHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};

  for (const [key, value] of Object.entries(headers)) {
    out[key] = SECRET_KEY.test(key) ? '••••' : value;
  }

  return out;
}

function logText(text: string | null): string | null {
  if (text === null) return null;

  try {
    return truncate(
      JSON.stringify(maskValue(JSON.parse(text) as unknown)),
      LOG_LIMIT,
    );
  } catch {
    return truncate(text, LOG_LIMIT);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/*
 * Runs a connector endpoint: URL/headers/body templating, field mapping,
 * auth, timeout, retries with backoff (idempotent calls only), request log
 * with secrets masked, and the test-call / dry-run used by the admin UI.
 */
@Injectable()
export class CnxExecutorService {
  private readonly logger = new Logger(CnxExecutorService.name);
  private readonly tokens = new Map<string, OAuthToken>();

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly connectors: CnxConnectorsService,
    @Inject(CNX_HTTP) private readonly http: CnxHttpClient,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* public entry for other modules: connectors.call('erp', 'create-invoice', {...}) */
  async call(
    connectorCode: string,
    endpointCode: string,
    input: Record<string, unknown>,
    options: CallOptions,
  ): Promise<ConnectorCallResult> {
    const connector = await this.connectors.getByCode(connectorCode);

    return this.run(connector, endpointCode, input, options);
  }

  async callById(
    connectorId: string,
    endpointCode: string,
    input: Record<string, unknown>,
    options: CallOptions,
  ): Promise<ConnectorCallResult> {
    return this.run(
      await this.connectors.getRow(connectorId),
      endpointCode,
      input,
      options,
    );
  }

  private async run(
    connector: ConnectorRow,
    endpointCode: string,
    input: Record<string, unknown>,
    options: CallOptions,
  ): Promise<ConnectorCallResult> {
    if (!connector.enabled && options.trigger !== 'test') {
      throw new ConflictException({
        code: 'CNX_CONNECTOR_DISABLED',
        message: 'The connector is disabled.',
      });
    }

    const endpoint = (await this.connectors.listEndpoints(connector.id)).find(
      (e) => e.code === endpointCode,
    );

    if (!endpoint || !endpoint.is_active) {
      throw new NotFoundException({
        code: 'CNX_ENDPOINT_NOT_FOUND',
        message: `Endpoint "${endpointCode}" was not found or is inactive.`,
      });
    }

    const credentials = decryptJson(connector.credentials_enc);
    const prepared = await this.prepare(
      connector,
      endpoint,
      input,
      credentials,
    );

    if (options.dryRun) {
      return {
        ok: true,
        dry_run: true,
        status: null,
        attempts: 0,
        duration_ms: 0,
        data: null,
        error: null,
        log_id: null,
        request: {
          method: prepared.method,
          url: prepared.logUrl,
          headers: maskHeaders(prepared.headers),
          body: maskValue(prepared.body),
        },
      };
    }

    const bodyText =
      prepared.body === undefined ? undefined : JSON.stringify(prepared.body);
    const canRetry =
      ['GET', 'PUT', 'DELETE'].includes(prepared.method) || endpoint.idempotent;
    const maxAttempts = canRetry ? connector.retry_max + 1 : 1;
    const started = Date.now();
    let attempts = 0;
    let response: CnxHttpResponse | null = null;
    let error: string | null = null;

    while (attempts < maxAttempts) {
      attempts += 1;
      error = null;

      try {
        response = await this.http.request({
          method: prepared.method,
          url: prepared.url,
          headers: prepared.headers,
          body: bodyText,
          timeout_ms: connector.timeout_ms,
        });

        if (
          !RETRY_STATUSES.includes(response.status) ||
          attempts >= maxAttempts
        )
          break;

        await sleep(
          this.backoff(connector, attempts, response.headers['retry-after']),
        );
      } catch (e) {
        response = null;
        error = truncate(errorMessage(e), 300);

        if (attempts >= maxAttempts) break;

        await sleep(this.backoff(connector, attempts, undefined));
      }
    }

    const duration = Date.now() - started;
    const ok =
      response !== null && endpoint.success_statuses.includes(response.status);

    if (response && !ok) error = `HTTP ${response.status}`;

    let data: unknown = null;

    if (response) {
      data = this.parse(response);

      if (ok && endpoint.response_mapping.length > 0) {
        try {
          data = applyMapping(data, endpoint.response_mapping);
        } catch (e) {
          error = truncate(errorMessage(e), 300);
        }
      }
    }

    const logId = await this.log(
      connector,
      endpoint,
      prepared,
      bodyText ?? null,
      response,
      {
        attempts,
        duration,
        ok: ok && error === null,
        error,
        options,
      },
    );

    return {
      ok: ok && error === null,
      dry_run: false,
      status: response?.status ?? null,
      attempts,
      duration_ms: duration,
      data,
      error,
      log_id: logId,
      request: null,
    };
  }

  private backoff(
    connector: ConnectorRow,
    attempt: number,
    retryAfter: string | undefined,
  ): number {
    const asked = retryAfter ? Number(retryAfter) * 1000 : NaN;

    if (Number.isFinite(asked) && asked > 0)
      return Math.min(asked, RETRY_CAP_MS);

    const base = connector.retry_backoff_ms * 2 ** (attempt - 1);

    return Math.min(
      base + Math.floor(Math.random() * base * 0.2),
      RETRY_CAP_MS,
    );
  }

  private parse(response: CnxHttpResponse): unknown {
    const type = response.headers['content-type'] ?? '';

    if (!type.includes('json'))
      return response.body.length > 0 ? truncate(response.body, 20000) : null;

    try {
      return JSON.parse(response.body) as unknown;
    } catch {
      return truncate(response.body, 20000);
    }
  }

  /* ---------------- request building ---------------- */

  private async prepare(
    connector: ConnectorRow,
    endpoint: EndpointRow,
    input: Record<string, unknown>,
    credentials: Record<string, string>,
  ): Promise<PreparedRequest> {
    const mapped =
      endpoint.request_mapping.length > 0
        ? applyMapping(input, endpoint.request_mapping)
        : {};
    const context: Record<string, unknown> = { input, mapped };
    const path = renderPath(endpoint.path, context);
    const url = assertUrlAllowed(`${connector.base_url}${path}`);
    const logUrl = new URL(url.toString());
    const query = renderTemplate(endpoint.query_template, context);
    const headers: Record<string, string> = { Accept: 'application/json' };

    for (const [k, v] of Object.entries(asRecord(query) ?? {})) {
      url.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v));
      logUrl.searchParams.set(
        k,
        SECRET_KEY.test(k)
          ? '••••'
          : typeof v === 'string'
            ? v
            : JSON.stringify(v),
      );
    }

    for (const [k, v] of Object.entries(connector.default_headers)) {
      if (!FORBIDDEN_HEADERS.has(k.toLowerCase())) headers[k] = String(v);
    }

    const extra = renderTemplate(endpoint.headers_template, context);

    for (const [k, v] of Object.entries(asRecord(extra) ?? {})) {
      if (
        !FORBIDDEN_HEADERS.has(k.toLowerCase()) &&
        v !== undefined &&
        v !== null
      ) {
        headers[k] = typeof v === 'string' ? v : JSON.stringify(v);
      }
    }

    await this.applyAuth(connector, credentials, headers, url, logUrl);

    let body: unknown;

    if (endpoint.method !== 'GET' && endpoint.method !== 'DELETE') {
      if (
        endpoint.body_template !== null &&
        endpoint.body_template !== undefined
      ) {
        body = renderTemplate(endpoint.body_template, context);
      } else if (endpoint.request_mapping.length > 0) {
        body = mapped;
      } else if (Object.keys(input).length > 0) {
        body = input;
      }

      if (body !== undefined) headers['Content-Type'] = 'application/json';
    }

    return {
      method: endpoint.method,
      url: url.toString(),
      logUrl: logUrl.toString(),
      headers,
      body,
    };
  }

  private async applyAuth(
    connector: ConnectorRow,
    credentials: Record<string, string>,
    headers: Record<string, string>,
    url: URL,
    logUrl: URL,
  ): Promise<void> {
    const cfg = connector.auth_config;

    switch (connector.auth_type) {
      case 'api_key_header':
        headers[str(cfg.header_name) ?? 'X-API-Key'] =
          credentials.api_key ?? '';
        break;
      case 'api_key_query': {
        const name = str(cfg.param_name) ?? 'api_key';

        url.searchParams.set(name, credentials.api_key ?? '');
        logUrl.searchParams.set(name, '••••');
        break;
      }
      case 'bearer':
        headers.Authorization = `Bearer ${credentials.token ?? ''}`;
        break;
      case 'basic':
        headers.Authorization = `Basic ${Buffer.from(
          `${credentials.username ?? ''}:${credentials.password ?? ''}`,
        ).toString('base64')}`;
        break;
      case 'oauth2_client_credentials':
        headers.Authorization = `Bearer ${await this.oauthToken(connector, credentials)}`;
        break;
      default:
        break;
    }
  }

  private async oauthToken(
    connector: ConnectorRow,
    credentials: Record<string, string>,
  ): Promise<string> {
    const cached = this.tokens.get(connector.id);

    if (cached && cached.expires_at > Date.now() + 30000) return cached.token;

    const tokenUrl = str(connector.auth_config.token_url);

    if (!tokenUrl) {
      throw new UnprocessableEntityException({
        code: 'CNX_OAUTH_TOKEN_URL_MISSING',
        message:
          'auth_config.token_url is required for oauth2_client_credentials.',
      });
    }

    assertUrlAllowed(tokenUrl);

    const form = new URLSearchParams({ grant_type: 'client_credentials' });
    const scope = str(connector.auth_config.scope);
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    };

    if (scope) form.set('scope', scope);

    if (connector.auth_config.client_auth === 'basic') {
      headers.Authorization = `Basic ${Buffer.from(
        `${credentials.client_id ?? ''}:${credentials.client_secret ?? ''}`,
      ).toString('base64')}`;
    } else {
      form.set('client_id', credentials.client_id ?? '');
      form.set('client_secret', credentials.client_secret ?? '');
    }

    let response: CnxHttpResponse;

    try {
      response = await this.http.request({
        method: 'POST',
        url: tokenUrl,
        headers,
        body: form.toString(),
        timeout_ms: connector.timeout_ms,
      });
    } catch (e) {
      throw new UnprocessableEntityException({
        code: 'CNX_OAUTH_FAILED',
        message: `The token endpoint could not be reached: ${truncate(errorMessage(e), 200)}`,
      });
    }

    const json = asRecord(this.parse(response));
    const token = str(json?.access_token);

    if (response.status >= 400 || !token) {
      throw new UnprocessableEntityException({
        code: 'CNX_OAUTH_FAILED',
        message: `The token endpoint answered ${response.status} without an access_token.`,
      });
    }

    const lifetime =
      typeof json?.expires_in === 'number' ? json.expires_in : 300;

    this.tokens.set(connector.id, {
      token,
      expires_at: Date.now() + lifetime * 1000,
    });

    return token;
  }

  /* ---------------- log ---------------- */

  private async log(
    connector: ConnectorRow,
    endpoint: EndpointRow,
    prepared: PreparedRequest,
    bodyText: string | null,
    response: CnxHttpResponse | null,
    meta: {
      attempts: number;
      duration: number;
      ok: boolean;
      error: string | null;
      options: CallOptions;
    },
  ): Promise<string | null> {
    try {
      const [row] = await this.db()('cnx_request_log')
        .withSchema(APP)
        .insert({
          connector_id: connector.id,
          endpoint_id: endpoint.id,
          endpoint_code: endpoint.code,
          trigger: meta.options.trigger,
          method: prepared.method,
          url: truncate(prepared.logUrl, 1000),
          request_headers: JSON.stringify(maskHeaders(prepared.headers)),
          request_body: logText(bodyText),
          response_status: response?.status ?? null,
          response_body: response ? logText(response.body) : null,
          attempts: meta.attempts,
          duration_ms: meta.duration,
          ok: meta.ok,
          error: meta.error,
          correlation_id: meta.options.correlationId ?? null,
          created_by: meta.options.userId,
        })
        .returning<{ id: string }[]>('id');

      return row.id;
    } catch (e) {
      this.logger.warn(`connector log failed: ${errorMessage(e)}`);

      return null;
    }
  }

  /* read helpers for the controller */
  async logs(query: {
    connector_id?: string;
    ok?: string;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }) {
    const q = this.db()('cnx_request_log').withSchema(APP);

    if (query.connector_id) void q.where({ connector_id: query.connector_id });
    if (query.ok) void q.where({ ok: query.ok === 'true' });
    if (query.from) void q.where('created_at', '>=', query.from);
    if (query.to) void q.where('created_at', '<=', query.to);

    const items = await q
      .orderBy('created_at', 'desc')
      .limit(query.limit ?? 50)
      .offset(query.offset ?? 0)
      .select<RequestLogRow[]>('*');

    return { items };
  }

  async logById(id: string) {
    const row = await this.db()('cnx_request_log')
      .withSchema(APP)
      .where({ id })
      .select<RequestLogRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CNX_LOG_NOT_FOUND',
        message: 'Log entry was not found.',
      });
    }

    return row;
  }
}
