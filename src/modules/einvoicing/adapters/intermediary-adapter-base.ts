import { errorInfo } from '../common/ein-types';
import type {
  HttpClient,
  HttpRequest,
  HttpResponse,
} from '../common/http-client';
import { ERR } from '../einvoicing.constants';

import type {
  AdapterMessage,
  AdapterSettings,
  BuiltDocument,
  CancelResult,
  ConnectionTestResult,
  EinvoiceAdapter,
  FieldSpec,
  NeutralInvoice,
  SettingsIssue,
  SettingsValidation,
  StatusContext,
  SubmitContext,
  SubmitResult,
} from './adapter.types';

/*
 * Base class of the adapters that reach the tax authority through an accredited
 * provider (FR platform PA/PDP, IT SDI intermediary, TR integrator, AE Peppol
 * ASP, CN Leqi provider). NOTHING is wired to it yet: no provider is chosen.
 *
 * A subclass supplies the parts that differ per provider and per country; this
 * class owns what is the same everywhere:
 *   - the provider credential / config fields (api key, base url, provider name),
 *   - settings validation of those fields,
 *   - the HTTP call with a timeout, network errors and HTTP status classification
 *     (401/403/408/425/429/5xx = transient_error, other 4xx = rejected),
 *   - the pending / accepted / rejected mapping through one hook (readProviderAnswer).
 *
 * What a subclass MUST implement (the abstract members):
 *   countryCode, displayName          identity
 *   usesIcv                           true only when the country wants a gapless counter
 *   extraCredentialFields()           credentials beyond the provider api key
 *   extraConfigFields()               config beyond provider name / base url
 *   validateCountrySettings()         country rules (tax id format, channel code ...)
 *   buildDocument()                   NeutralInvoice -> the country format
 *                                     (FatturaPA, Factur-X, UBL-TR, PINT-AE, provider JSON)
 *   providerRequest()                 the HTTP request that sends a built document
 *   readProviderAnswer()              provider answer -> SubmitResult fields
 * Optional hooks: providerStatusRequest(), providerCancelRequest(), authHeaders().
 */

export interface ProviderCall {
  /* path below provider_base_url, starting with / */
  path: string;
  method: HttpRequest['method'];
  body?: string;
  headers?: Record<string, string>;
}

export interface ProviderAnswer {
  outcome: SubmitResult['outcome'];
  authority_reference: string | null;
  qr_payload: string | null;
  messages: AdapterMessage[];
}

export const PROVIDER_FIELD = {
  API_KEY: 'provider_api_key',
  NAME: 'provider_name',
  BASE_URL: 'provider_base_url',
} as const;

const DEFAULT_TIMEOUT_MS = 30000;

export abstract class IntermediaryAdapterBase implements EinvoiceAdapter {
  abstract readonly countryCode: string;
  abstract readonly displayName: string;
  abstract readonly usesIcv: boolean;
  readonly implemented = true;

  /* ------------------------- to implement ------------------------- */

  protected abstract extraCredentialFields(): FieldSpec[];
  protected abstract extraConfigFields(): FieldSpec[];
  protected abstract validateCountrySettings(
    settings: AdapterSettings,
    credentials: Record<string, string>,
  ): SettingsIssue[];
  abstract buildDocument(
    input: NeutralInvoice,
    settings: AdapterSettings,
    credentials?: Record<string, string>,
  ): BuiltDocument;
  protected abstract providerRequest(ctx: SubmitContext): ProviderCall;
  protected abstract readProviderAnswer(
    status: number,
    body: string,
  ): ProviderAnswer;

  /* ------------------------- optional hooks ------------------------- */

  /* the default is "Authorization: Bearer <provider_api_key>" */
  protected authHeaders(
    credentials: Record<string, string>,
  ): Record<string, string> {
    const key = credentials[PROVIDER_FIELD.API_KEY];

    return key ? { Authorization: `Bearer ${key}` } : {};
  }

  /* return null when the provider has no status call (answers are final) */
  protected providerStatusRequest(ctx: StatusContext): ProviderCall | null {
    void ctx;

    return null;
  }

  protected providerCancelRequest(ctx: StatusContext): ProviderCall | null {
    void ctx;

    return null;
  }

  /* ------------------------- fields and settings ------------------------- */

  requiredCredentialFields(): FieldSpec[] {
    return [
      {
        key: PROVIDER_FIELD.API_KEY,
        label: 'Provider API key / token',
        location: 'credentials',
        type: 'secret',
        required: true,
        help: 'Issued by the accredited provider.',
      },
      ...this.extraCredentialFields(),
    ];
  }

  configFields(): FieldSpec[] {
    return [
      {
        key: PROVIDER_FIELD.NAME,
        label: 'Provider name',
        location: 'config',
        type: 'string',
        required: true,
      },
      {
        key: PROVIDER_FIELD.BASE_URL,
        label: 'Provider API base URL',
        location: 'config',
        type: 'string',
        required: true,
        help: 'https://... root of the provider API.',
      },
      ...this.extraConfigFields(),
    ];
  }

  validateSettings(
    settings: AdapterSettings,
    credentials: Record<string, string>,
  ): SettingsValidation {
    const errors: SettingsIssue[] = [];
    const base = settings.config[PROVIDER_FIELD.BASE_URL];

    if (!credentials[PROVIDER_FIELD.API_KEY]) {
      errors.push({
        field: `credentials.${PROVIDER_FIELD.API_KEY}`,
        code: ERR.SETTINGS_INVALID,
        message: 'The provider API key is required.',
      });
    }

    if (typeof base !== 'string' || !/^https:\/\//i.test(base)) {
      errors.push({
        field: `config.${PROVIDER_FIELD.BASE_URL}`,
        code: ERR.SETTINGS_INVALID,
        message:
          'The provider base URL is required and must start with https://.',
      });
    }

    if (
      typeof settings.config[PROVIDER_FIELD.NAME] !== 'string' ||
      settings.config[PROVIDER_FIELD.NAME] === ''
    ) {
      errors.push({
        field: `config.${PROVIDER_FIELD.NAME}`,
        code: ERR.SETTINGS_INVALID,
        message: 'The provider name is required.',
      });
    }

    for (const issue of this.validateCountrySettings(settings, credentials))
      errors.push(issue);

    return { ok: errors.length === 0, errors };
  }

  /* ------------------------- the provider calls ------------------------- */

  private async call(
    http: HttpClient,
    settings: AdapterSettings,
    credentials: Record<string, string>,
    call: ProviderCall,
  ): Promise<HttpResponse> {
    const rawBase: unknown = settings.config[PROVIDER_FIELD.BASE_URL];
    const base = (typeof rawBase === 'string' ? rawBase : '').replace(
      /\/+$/,
      '',
    );
    const timeout = Number(settings.config.timeout_ms);

    return http.request({
      method: call.method,
      url: `${base}${call.path}`,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...this.authHeaders(credentials),
        ...(call.headers ?? {}),
      },
      body: call.body,
      timeout_ms:
        Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
    });
  }

  private failure(
    status: number | null,
    code: string,
    message: string,
    raw: unknown,
  ): SubmitResult {
    return {
      outcome: 'transient_error',
      http_status: status,
      authority_reference: null,
      qr_payload: null,
      messages: [{ code, message, category: null, severity: 'error' }],
      raw_response: raw,
    };
  }

  /* the same classification for every provider; the hook only sees 2xx and permanent 4xx */
  private async exchange(
    http: HttpClient,
    settings: AdapterSettings,
    credentials: Record<string, string>,
    call: ProviderCall,
  ): Promise<SubmitResult> {
    let response: HttpResponse;

    try {
      response = await this.call(http, settings, credentials, call);
    } catch (error) {
      const info = errorInfo(error, 'EIN_NETWORK');

      return this.failure(
        null,
        'EIN_NETWORK',
        `The provider could not be reached: ${info.message}`,
        null,
      );
    }

    const status = response.status;

    if (status === 401 || status === 403) {
      return this.failure(
        status,
        'EIN_PROVIDER_AUTH',
        'The provider refused the credentials.',
        response.body,
      );
    }

    if (status === 408 || status === 425 || status === 429 || status >= 500) {
      return this.failure(
        status,
        'EIN_PROVIDER_UNAVAILABLE',
        `The provider answered ${String(status)}.`,
        response.body,
      );
    }

    const answer = this.readProviderAnswer(status, response.body);

    return {
      outcome: answer.outcome,
      http_status: status,
      authority_reference: answer.authority_reference,
      qr_payload: answer.qr_payload,
      messages: answer.messages,
      raw_response: response.body,
    };
  }

  submit(ctx: SubmitContext): Promise<SubmitResult> {
    return this.exchange(
      ctx.http,
      ctx.settings,
      ctx.credentials,
      this.providerRequest(ctx),
    );
  }

  async getStatus(ctx: StatusContext): Promise<SubmitResult> {
    const call = this.providerStatusRequest(ctx);

    if (!call) {
      return {
        outcome: 'pending',
        http_status: null,
        authority_reference: ctx.document.authority_reference,
        qr_payload: null,
        messages: [],
        raw_response: null,
      };
    }

    const result = await this.exchange(
      ctx.http,
      ctx.settings,
      ctx.credentials,
      call,
    );

    /* polling must never trigger a resend: a failed poll stays pending */
    if (result.outcome === 'transient_error')
      return { ...result, outcome: 'pending' };

    return result;
  }

  async cancel(ctx: StatusContext): Promise<CancelResult> {
    const call = this.providerCancelRequest(ctx);

    if (!call) {
      return {
        cancelled: false,
        messages: [
          {
            code: ERR.COUNTRY_NOT_IMPLEMENTED,
            message:
              'This provider has no cancel call; issue a credit note instead.',
            category: null,
            severity: 'error',
          },
        ],
        raw_response: null,
      };
    }

    const result = await this.exchange(
      ctx.http,
      ctx.settings,
      ctx.credentials,
      call,
    );

    return {
      cancelled: result.outcome === 'accepted' || result.outcome === 'pending',
      messages: result.messages,
      raw_response: result.raw_response,
    };
  }

  async testConnection(ctx: StatusContext): Promise<ConnectionTestResult> {
    const call = this.providerStatusRequest(ctx);

    if (!call) {
      return {
        ok: true,
        message: 'Settings are valid (this provider has no connection test).',
        details: {},
      };
    }

    const result = await this.exchange(
      ctx.http,
      ctx.settings,
      ctx.credentials,
      call,
    );

    return {
      ok: result.outcome !== 'transient_error',
      message:
        result.outcome === 'transient_error'
          ? (result.messages[0]?.message ?? 'Failed.')
          : 'The provider answered.',
      details: { http_status: result.http_status },
    };
  }
}
