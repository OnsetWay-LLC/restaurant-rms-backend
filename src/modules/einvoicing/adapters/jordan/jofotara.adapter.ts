import { randomUUID } from 'crypto';

import { Injectable } from '@nestjs/common';

import { asRecord, asString } from '../../common/ein-types';
import type {
  HttpClient,
  HttpRequest,
  HttpResponse,
} from '../../common/http-client';
import type {
  AdapterMessage,
  AdapterSettings,
  BuiltDocument,
  ConnectionTestResult,
  EinvoiceAdapter,
  FieldSpec,
  NeutralInvoice,
  SettingsIssue,
  SettingsValidation,
  StatusContext,
  SubmitContext,
  SubmitResult,
} from '../adapter.types';

import {
  buildJordanDocument,
  JO_SCOPES,
  JO_TAXPAYER_TYPES,
  parseJoConfig,
} from './jo-document';

/*
 * Jordan - JoFotara (Income and Sales Tax Department), technical guide v1.4.
 *
 *   POST {base_url}   headers Client-Id, Secret-Key, Content-Type: application/json
 *   body              { "invoice": "<base64 of the UBL 2.1 XML>" }
 *
 * The guide documents the request only. The response layout used below
 * (EINV_RESULTS / EINV_QR / EINV_NUM ...) is what the production service is
 * known to return; the parser is tolerant, see interpretJordanResponse.
 */

export const JO_PRODUCTION_URL =
  'https://backend.jofotara.gov.jo/core/invoices/';
/* NOT in the guide: the documented URL is production only. Override with config.base_url. */
export const JO_SANDBOX_URL = 'https://sandbox.jofotara.gov.jo/core/invoices/';

export const JO_CREDENTIAL_FIELDS: FieldSpec[] = [
  {
    key: 'client_id',
    label: 'Client ID',
    location: 'credentials',
    type: 'string',
    required: true,
    help: 'From the device link screen of the national invoicing system (JoFotara).',
  },
  {
    key: 'secret_key',
    label: 'Secret key',
    location: 'credentials',
    type: 'secret',
    required: true,
    help: 'Generated together with the client id.',
  },
];

export const JO_CONFIG_FIELDS: FieldSpec[] = [
  {
    key: 'taxpayer_type',
    label: 'Taxpayer type',
    location: 'config',
    type: 'select',
    required: true,
    options: [...JO_TAXPAYER_TYPES],
    default: 'general_sales',
    help: 'income = not registered for sales tax; general_sales; special_sales.',
  },
  {
    key: 'invoice_scope',
    label: 'Invoice scope',
    location: 'config',
    type: 'select',
    required: true,
    options: [...JO_SCOPES],
    default: 'local',
  },
  {
    key: 'activity_number',
    label: 'Income source (activity) sequence number',
    location: 'config',
    type: 'string',
    required: true,
  },
  {
    key: 'seller_tax_number',
    label: 'Seller tax number (overrides the restaurant profile)',
    location: 'config',
    type: 'string',
    required: false,
  },
  {
    key: 'seller_name',
    label: 'Seller registered name (overrides the restaurant profile)',
    location: 'config',
    type: 'string',
    required: false,
  },
  {
    key: 'base_url',
    label: 'Endpoint URL (default by environment)',
    location: 'config',
    type: 'string',
    required: false,
  },
  {
    key: 'timeout_ms',
    label: 'Request timeout (ms)',
    location: 'config',
    type: 'number',
    required: false,
    default: 20000,
  },
  {
    key: 'buyer_required_threshold',
    label: 'Buyer name required above this cash amount',
    location: 'config',
    type: 'string',
    required: false,
    default: '10000',
  },
  {
    key: 'max_attempts',
    label: 'Automatic retries before the document is marked failed',
    location: 'config',
    type: 'number',
    required: false,
    default: 8,
  },
  {
    key: 'mock',
    label: 'TEST MODE: answer with a canned accepted response, nothing is sent',
    location: 'config',
    type: 'boolean',
    required: false,
    default: false,
  },
  {
    key: 'mock_reject',
    label: 'TEST MODE: the canned answer is a rejection',
    location: 'config',
    type: 'boolean',
    required: false,
    default: false,
  },
];

/* ------------------------- response handling ------------------------- */

function messagesOf(
  value: unknown,
  severity: AdapterMessage['severity'],
): AdapterMessage[] {
  if (!Array.isArray(value)) return [];

  const result: AdapterMessage[] = [];

  for (const item of value as unknown[]) {
    const rec = asRecord(item);

    if (!rec) continue;

    result.push({
      code: asString(rec.EINV_CODE) ?? asString(rec.code) ?? 'JO_UNKNOWN',
      message:
        asString(rec.EINV_MESSAGE) ?? asString(rec.message) ?? 'No message.',
      category: asString(rec.EINV_CATEGORY) ?? asString(rec.category),
      severity,
    });
  }

  return result;
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return null;
  }
}

/*
 * http status + body -> SubmitResult. Pure, exported for the unit tests.
 *   2xx and no errors             accepted (QR from EINV_QR)
 *   2xx with errors / 4xx         rejected (the error list is kept)
 *   401 / 403                     transient: wrong credentials, fixable in settings
 *   408 / 425 / 429 / 5xx         transient
 */
export function interpretJordanResponse(
  status: number,
  body: string,
): SubmitResult {
  const json = parseJson(body);
  const root = asRecord(json);
  const results = asRecord(root?.EINV_RESULTS);
  const errors = messagesOf(results?.ERRORS, 'error');
  const warnings = [
    ...messagesOf(results?.WARNINGS, 'warning'),
    ...messagesOf(results?.INFO, 'info'),
  ];
  const resultStatus = asString(results?.status);
  const qr =
    asString(root?.EINV_QR) ?? asString(root?.qr) ?? asString(root?.QR);
  const reference =
    asString(root?.EINV_NUM) ??
    asString(root?.EINV_INV_UUID) ??
    asString(root?.reference);
  const raw: unknown = json ?? body.slice(0, 2000);

  if (status === 401 || status === 403) {
    return {
      outcome: 'transient_error',
      http_status: status,
      authority_reference: null,
      qr_payload: null,
      messages: [
        {
          code: 'EIN_AUTH_FAILED',
          message: 'JoFotara refused the Client-Id / Secret-Key.',
          category: 'auth',
          severity: 'error',
        },
        ...errors,
      ],
      raw_response: raw,
    };
  }

  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return {
      outcome: 'transient_error',
      http_status: status,
      authority_reference: null,
      qr_payload: null,
      messages: [
        {
          code: 'EIN_AUTHORITY_UNAVAILABLE',
          message: `JoFotara answered HTTP ${status}.`,
          category: 'network',
          severity: 'error',
        },
        ...errors,
      ],
      raw_response: raw,
    };
  }

  const ok = status >= 200 && status < 300;
  const failedFlag =
    resultStatus !== null && resultStatus.toUpperCase() !== 'PASS';

  if (ok && errors.length === 0 && !failedFlag) {
    const messages = [...warnings];

    if (!qr) {
      messages.push({
        code: 'EIN_QR_MISSING',
        message: 'The authority accepted the invoice but returned no QR code.',
        category: 'response',
        severity: 'warning',
      });
    }

    return {
      outcome: 'accepted',
      http_status: status,
      authority_reference: reference,
      qr_payload: qr,
      messages,
      raw_response: raw,
    };
  }

  const messages =
    errors.length > 0
      ? errors
      : [
          {
            code: 'EIN_REJECTED',
            message: `JoFotara rejected the invoice (HTTP ${status}).`,
            category: 'response',
            severity: 'error' as const,
          },
        ];

  return {
    outcome: 'rejected',
    http_status: status,
    authority_reference: null,
    qr_payload: null,
    messages: [...messages, ...warnings],
    raw_response: raw,
  };
}

/* ------------------------------ test mode ------------------------------ */

/*
 * config.mock = true: this client plays JoFotara. It decodes the posted
 * invoice, and answers like the real service would for a good (or, with
 * config.mock_reject, a bad) invoice. No network is used.
 */
export class MockJofotaraClient implements HttpClient {
  constructor(private readonly reject: boolean) {}

  request(req: HttpRequest): Promise<HttpResponse> {
    const parsed = asRecord(parseJson(req.body ?? ''));
    const encoded = asString(parsed?.invoice);

    if (!encoded) {
      return Promise.resolve({
        status: 400,
        body: JSON.stringify({
          EINV_RESULTS: {
            status: 'ERROR',
            ERRORS: [
              {
                EINV_CATEGORY: 'mock',
                EINV_CODE: 'MOCK_NO_INVOICE',
                EINV_MESSAGE: 'The body has no invoice field.',
              },
            ],
          },
        }),
      });
    }

    const xml = Buffer.from(encoded, 'base64').toString('utf8');
    const uuid = /<cbc:UUID>([^<]*)<\/cbc:UUID>/.exec(xml)?.[1] ?? randomUUID();

    if (this.reject) {
      return Promise.resolve({
        status: 400,
        body: JSON.stringify({
          EINV_RESULTS: {
            status: 'ERROR',
            ERRORS: [
              {
                EINV_CATEGORY: 'mock',
                EINV_CODE: 'MOCK_REJECTED',
                EINV_MESSAGE: 'Canned rejection (config.mock_reject = true).',
              },
            ],
          },
        }),
      });
    }

    const number = `MOCK-${uuid.slice(0, 8).toUpperCase()}`;

    return Promise.resolve({
      status: 200,
      body: JSON.stringify({
        EINV_RESULTS: {
          status: 'PASS',
          INFO: [
            {
              EINV_CATEGORY: 'mock',
              EINV_CODE: 'MOCK_OK',
              EINV_MESSAGE: 'Canned accepted response (config.mock = true).',
            },
          ],
          WARNINGS: [],
          ERRORS: [],
        },
        EINV_STATUS: 'SUBMITTED',
        EINV_NUM: number,
        EINV_INV_UUID: uuid,
        EINV_QR: Buffer.from(`MOCK|${uuid}|${number}`, 'utf8').toString(
          'base64',
        ),
      }),
    });
  }
}

/* ------------------------------- adapter ------------------------------- */

function sendError(error: unknown): SubmitResult {
  return {
    outcome: 'transient_error',
    http_status: null,
    authority_reference: null,
    qr_payload: null,
    messages: [
      {
        code: 'EIN_NETWORK_ERROR',
        message: error instanceof Error ? error.message : String(error),
        category: 'network',
        severity: 'error',
      },
    ],
    raw_response: null,
  };
}

@Injectable()
export class JofotaraAdapter implements EinvoiceAdapter {
  readonly countryCode = 'JO';
  readonly displayName = 'Jordan - JoFotara (ISTD)';
  readonly implemented = true;
  readonly usesIcv = true;

  requiredCredentialFields(): FieldSpec[] {
    return JO_CREDENTIAL_FIELDS;
  }

  configFields(): FieldSpec[] {
    return JO_CONFIG_FIELDS;
  }

  validateSettings(
    settings: AdapterSettings,
    credentials: Record<string, string>,
  ): SettingsValidation {
    const cfg = parseJoConfig(settings.config);
    const errors: SettingsIssue[] = [];

    if (!cfg.mock) {
      for (const key of ['client_id', 'secret_key']) {
        if (!credentials[key]) {
          errors.push({
            field: `credentials.${key}`,
            code: 'EIN_CREDENTIALS_MISSING',
            message: `${key} is required.`,
          });
        }
      }
    }

    if (!cfg.activity_number) {
      errors.push({
        field: 'config.activity_number',
        code: 'JO_ACTIVITY_NUMBER',
        message: 'The income source (activity) sequence number is required.',
      });
    }

    const type = settings.config.taxpayer_type;

    if (type !== undefined && !JO_TAXPAYER_TYPES.some((t) => t === type)) {
      errors.push({
        field: 'config.taxpayer_type',
        code: 'JO_TAXPAYER_TYPE',
        message:
          'taxpayer_type must be income, general_sales or special_sales.',
      });
    }

    const scope = settings.config.invoice_scope;

    if (scope !== undefined && !JO_SCOPES.some((s) => s === scope)) {
      errors.push({
        field: 'config.invoice_scope',
        code: 'JO_INVOICE_SCOPE',
        message: 'invoice_scope must be local, export or development.',
      });
    }

    return { ok: errors.length === 0, errors };
  }

  buildDocument(
    input: NeutralInvoice,
    settings: AdapterSettings,
  ): BuiltDocument {
    return buildJordanDocument(input, settings.config);
  }

  endpoints(): { production: string | null; sandbox: string | null } {
    return { production: JO_PRODUCTION_URL, sandbox: JO_SANDBOX_URL };
  }

  private urlOf(settings: AdapterSettings): string {
    const cfg = parseJoConfig(settings.config);

    if (cfg.base_url) return cfg.base_url;

    return settings.environment === 'production'
      ? JO_PRODUCTION_URL
      : JO_SANDBOX_URL;
  }

  private headers(credentials: Record<string, string>): Record<string, string> {
    return {
      'Client-Id': credentials.client_id ?? '',
      'Secret-Key': credentials.secret_key ?? '',
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  async submit(ctx: SubmitContext): Promise<SubmitResult> {
    const cfg = parseJoConfig(ctx.settings.config);
    const http: HttpClient = cfg.mock
      ? new MockJofotaraClient(cfg.mock_reject)
      : ctx.http;
    const body = JSON.stringify({
      invoice: Buffer.from(ctx.built.content, 'utf8').toString('base64'),
    });

    try {
      const response = await http.request({
        method: 'POST',
        url: this.urlOf(ctx.settings),
        headers: this.headers(ctx.credentials),
        body,
        timeout_ms: cfg.timeout_ms,
      });

      return interpretJordanResponse(response.status, response.body);
    } catch (error) {
      return sendError(error);
    }
  }

  /*
   * The guide has no ping / credential check endpoint. Best effort: post an
   * empty invoice; 401/403 means bad credentials, any other answer means the
   * service is reachable.
   */
  async testConnection(ctx: StatusContext): Promise<ConnectionTestResult> {
    const cfg = parseJoConfig(ctx.settings.config);

    if (cfg.mock) {
      return {
        ok: true,
        message: 'Test mode (config.mock = true): nothing was contacted.',
        details: { mock: true },
      };
    }

    const url = this.urlOf(ctx.settings);

    try {
      const response = await ctx.http.request({
        method: 'POST',
        url,
        headers: this.headers(ctx.credentials),
        body: JSON.stringify({ invoice: '' }),
        timeout_ms: cfg.timeout_ms,
      });

      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          message: 'JoFotara refused the Client-Id / Secret-Key.',
          details: { url, http_status: response.status },
        };
      }

      return {
        ok: true,
        message: 'JoFotara is reachable and did not refuse the credentials.',
        details: { url, http_status: response.status },
      };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        details: { url },
      };
    }
  }
}
