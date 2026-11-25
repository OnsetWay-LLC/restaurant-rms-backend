import { Injectable } from '@nestjs/common';

import type { HttpClient, HttpResponse } from '../../common/http-client';
import { ERR } from '../../einvoicing.constants';
import type {
  AdapterSettings,
  BuiltDocument,
  CancelResult,
  ConnectionTestResult,
  EinvoiceAdapter,
  FieldSpec,
  HashChainSpec,
  NeutralInvoice,
  SettingsValidation,
  StatusContext,
  SubmitContext,
  SubmitResult,
} from '../adapter.types';

import {
  EG_CHAIN_SEED,
  EG_CONFIG_FIELDS,
  EG_CREDENTIAL_FIELDS,
  egUrls,
  parseEgConfig,
  validateEgSettings,
} from './eg-config';
import type { EgConfig, EgUrls } from './eg-config';
import {
  buildEgyptDocument,
  isReceiptReference,
  receiptUuidOfReference,
} from './eg-document';
import type { EgKind } from './eg-document';
import { MockEtaClient, mockSigner } from './eg-mock';
import {
  interpretCancel,
  interpretInvoiceDetails,
  interpretReceiptDetails,
  interpretReceiptSubmission,
  interpretSubmission,
  interpretTokenResponse,
  tokenFailure,
} from './eg-response';
import type { TokenResult } from './eg-response';
import { parseEgObject, serializeEta, sha256Hex } from './eg-serialize';
import type { EgObject } from './eg-serialize';
import {
  createSigner,
  PemKeySigner,
  SignerUnavailableError,
} from './eg-signer';

/*
 * Egypt - Egyptian Tax Authority (ETA).
 *
 *   e-invoice (B2B)  sign (CAdES-BES on the canonical JSON) and
 *                    POST {api}/api/v1.0/documentsubmissions   { documents: [ ... ] }
 *                    -> 202, then GET /api/v1.0/documents/{uuid}/details until valid / invalid
 *   e-receipt (B2C)  POST {api}/api/v1/receiptsubmissions      { receipts: [ ... ], signatures: [ ... ] }
 *                    -> 202, then GET /api/v1/receiptsubmissions/{submission}/details
 *   token            POST {id}/connect/token (client_credentials; a POS adds the posserial headers)
 *
 * Authority reference stored on the document: e-invoice = ETA uuid (26 chars);
 * e-receipt = "<receipt uuid (64 hex)>:<submission uuid>" (receiptUuidOfReference() cuts it).
 * A credit note / return receipt references the original's uuid.
 */

export const EG_TOKEN_SAFETY_SECONDS = 120;

interface CachedToken {
  token: string;
  expires_at: number;
}

function sendError(error: unknown): SubmitResult {
  return {
    outcome: 'transient_error',
    http_status: null,
    authority_reference: null,
    qr_payload: null,
    messages: [
      {
        code: ERR.NETWORK,
        message: error instanceof Error ? error.message : String(error),
        category: 'network',
        severity: 'error',
      },
    ],
    raw_response: null,
  };
}

function signerFailure(error: unknown): SubmitResult {
  const code =
    error instanceof SignerUnavailableError
      ? error.code
      : 'EG_SIGNER_UNAVAILABLE';
  const message = error instanceof Error ? error.message : String(error);

  return {
    outcome: 'transient_error',
    http_status: null,
    authority_reference: null,
    qr_payload: null,
    messages: [
      {
        code,
        message: `Signing failed: ${message}`,
        category: 'signer',
        severity: 'error',
      },
    ],
    raw_response: null,
  };
}

/* one chain of receipts per ETA environment and POS serial (ein_hash_chain.chain_key is 30 characters) */
export function chainKeyOf(settings: AdapterSettings): string {
  const cfg = parseEgConfig(settings.config);

  if (cfg.mock) return 'eg:mock';

  const env = settings.environment === 'production' ? 'prod' : 'sbx';

  return `eg:${env}:${sha256Hex(cfg.pos_serial || '-').slice(0, 10)}`;
}

function basicAuth(id: string, secret: string): string {
  return `Basic ${Buffer.from(`${id}:${secret}`, 'utf8').toString('base64')}`;
}

function kindOfDocument(doc: EgObject): EgKind {
  const type = doc.documentType;

  return type !== null && typeof type === 'object' && !Array.isArray(type)
    ? 'receipt'
    : 'invoice';
}

function stringAt(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

@Injectable()
export class EtaAdapter implements EinvoiceAdapter {
  readonly countryCode = 'EG';
  readonly displayName = 'Egypt - ETA e-Invoice / e-Receipt';
  readonly implemented = true;
  readonly usesIcv = true;
  /*
   * The chain is the receipt chain of the POS (previousUUID). E-invoices pass the
   * chain value through unchanged (document_hash = previous_hash).
   */
  readonly hashChain: HashChainSpec = {
    seed_hash: EG_CHAIN_SEED,
    key: chainKeyOf,
  };
  /* a corrected receipt / invoice gets a new content hash, a new chain position and a new ICV */
  readonly newIdentityOnResubmit = true;

  private readonly tokens = new Map<string, CachedToken>();

  requiredCredentialFields(): FieldSpec[] {
    return EG_CREDENTIAL_FIELDS;
  }

  configFields(): FieldSpec[] {
    return EG_CONFIG_FIELDS;
  }

  validateSettings(
    settings: AdapterSettings,
    credentials: Record<string, string>,
  ): SettingsValidation {
    const errors = validateEgSettings(settings, credentials);

    return { ok: errors.length === 0, errors };
  }

  buildDocument(
    input: NeutralInvoice,
    settings: AdapterSettings,
  ): BuiltDocument {
    return buildEgyptDocument(input, settings);
  }

  /* --------------------------------- token --------------------------------- */

  private async token(
    http: HttpClient,
    cfg: EgConfig,
    urls: EgUrls,
    credentials: Record<string, string>,
    kind: EgKind,
  ): Promise<TokenResult> {
    const isPos = kind === 'receipt';
    const clientId = isPos
      ? credentials.pos_client_id || credentials.client_id
      : credentials.client_id;
    const secret = isPos
      ? credentials.pos_client_secret || credentials.client_secret
      : credentials.client_secret;
    const behalf = isPos ? '' : (cfg.on_behalf_of_rin ?? '');
    const cacheKey = `${urls.id}|${kind}|${clientId ?? ''}|${behalf}|${cfg.pos_serial}`;
    const cached = this.tokens.get(cacheKey);

    if (cached && cached.expires_at > Date.now()) {
      return {
        ok: true,
        token: cached.token,
        expires_in: Math.floor((cached.expires_at - Date.now()) / 1000),
      };
    }

    if (!clientId || !secret) {
      return {
        ok: false,
        status: null,
        auth: true,
        code: ERR.CREDENTIALS_MISSING,
        message: 'The ETA client id and secret are not stored.',
      };
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    };
    let body: string;

    if (isPos) {
      /* Authenticate POS [OFF]: posserial, pososversion, posmodelframework, presharedkey headers + client credentials in the form */
      headers.posserial = cfg.pos_serial;
      headers.pososversion = cfg.pos_os_version;
      headers.posmodelframework = cfg.pos_model_framework;
      headers.presharedkey = credentials.pos_preshared_key ?? '';
      body = new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: secret,
      }).toString();
    } else {
      /* Login as taxpayer system [OFF]: HTTP Basic + grant_type, optional scope; intermediaries add onbehalfof */
      headers.Authorization = basicAuth(clientId, secret);

      if (behalf) headers.onbehalfof = behalf;

      body = new URLSearchParams({
        grant_type: 'client_credentials',
        scope: 'InvoicingAPI',
      }).toString();
    }

    const response = await http.request({
      method: 'POST',
      url: `${urls.id}/connect/token`,
      headers,
      body,
      timeout_ms: cfg.timeout_ms,
    });
    const result = interpretTokenResponse(response.status, response.body);

    if (result.ok) {
      this.tokens.set(cacheKey, {
        token: result.token,
        expires_at:
          Date.now() +
          Math.max(60, result.expires_in - EG_TOKEN_SAFETY_SECONDS) * 1000,
      });
    }

    return result;
  }

  private forgetTokens(): void {
    this.tokens.clear();
  }

  private bearer(token: string): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  private credentialsOf(
    cfg: EgConfig,
    given: Record<string, string>,
  ): Record<string, string> {
    if (!cfg.mock) return given;

    return {
      client_id: 'mock-client',
      client_secret: 'mock-secret',
      pos_preshared_key: 'mock-key',
      ...given,
    };
  }

  /* --------------------------------- submit --------------------------------- */

  async submit(ctx: SubmitContext): Promise<SubmitResult> {
    const cfg = parseEgConfig(ctx.settings.config);
    const urls = egUrls(cfg, ctx.settings.environment);
    const http: HttpClient = cfg.mock
      ? new MockEtaClient(cfg.mock_reject)
      : ctx.http;
    const credentials = this.credentialsOf(cfg, ctx.credentials);
    const doc = parseEgObject(ctx.built.content);

    if (!doc) {
      return {
        outcome: 'rejected',
        http_status: null,
        authority_reference: null,
        qr_payload: null,
        messages: [
          {
            code: 'EG_PAYLOAD',
            message:
              'The stored document is not valid JSON; use resubmit to rebuild it.',
            category: 'payload',
            severity: 'error',
          },
        ],
        raw_response: null,
      };
    }

    const kind = kindOfDocument(doc);
    let body: string;
    let url: string;
    let own: string;
    let receiptUuid: string | null = null;

    try {
      const signer = createSigner(
        cfg,
        credentials,
        ctx.http,
        cfg.mock ? mockSigner() : null,
      );

      if (kind === 'invoice') {
        if (!signer) {
          throw new SignerUnavailableError(
            'EG_SIGNER_MISSING',
            'An e-invoice must be signed: signer_mode cannot be none.',
          );
        }

        const signature = await signer.signCanonical(serializeEta(doc));
        const signed: EgObject = {
          ...doc,
          signatures: [
            { signatureType: 'I', value: signature.signature_base64 },
          ],
        };

        body = JSON.stringify({ documents: [signed] });
        url = `${urls.api}/api/v1.0/documentsubmissions`;
        own = stringAt(doc.internalID);
      } else {
        const header = doc.header;
        const headerRecord =
          header !== null &&
          typeof header === 'object' &&
          !Array.isArray(header)
            ? header
            : null;
        const batch: EgObject = { receipts: [doc] };

        if (signer && cfg.sign_receipts) {
          const signature = await signer.signCanonical(serializeEta(batch));

          body = JSON.stringify({
            receipts: [doc],
            signatures: [
              { signatureType: 'I', value: signature.signature_base64 },
            ],
          });
        } else {
          body = JSON.stringify(batch);
        }

        url = `${urls.receipts_api}/api/v1/receiptsubmissions`;
        own = stringAt(headerRecord?.receiptNumber);
        receiptUuid = stringAt(headerRecord?.uuid) || null;
      }
    } catch (error) {
      return signerFailure(error);
    }

    try {
      const token = await this.token(http, cfg, urls, credentials, kind);

      if (!token.ok) return tokenFailure(token);

      const response = await http.request({
        method: 'POST',
        url,
        headers: this.bearer(token.token),
        body,
        timeout_ms: cfg.timeout_ms,
      });

      if (response.status === 401) this.forgetTokens();

      return interpretSubmission(
        { kind, own_id: own, receipt_uuid: receiptUuid },
        response.status,
        response.body,
      );
    } catch (error) {
      return sendError(error);
    }
  }

  /* -------------------------------- status -------------------------------- */

  private pending(message: string): SubmitResult {
    return {
      outcome: 'pending',
      http_status: null,
      authority_reference: null,
      qr_payload: null,
      messages: [
        {
          code: 'EG_STATUS_PENDING',
          message,
          category: 'status',
          severity: 'info',
        },
      ],
      raw_response: null,
    };
  }

  /* never answers transient_error: the core would put the document back in the send queue */
  async getStatus(ctx: StatusContext): Promise<SubmitResult> {
    const cfg = parseEgConfig(ctx.settings.config);
    const urls = egUrls(cfg, ctx.settings.environment);
    const http: HttpClient = cfg.mock
      ? new MockEtaClient(cfg.mock_reject)
      : ctx.http;
    const credentials = this.credentialsOf(cfg, ctx.credentials);
    const reference = ctx.document.authority_reference;

    if (!reference) return this.pending('The document has no ETA uuid yet.');

    const receipt = isReceiptReference(reference);
    const kind: EgKind = receipt ? 'receipt' : 'invoice';

    try {
      const token = await this.token(http, cfg, urls, credentials, kind);

      if (!token.ok)
        return this.pending(`No token for the status call: ${token.message}`);

      const get = (url: string): Promise<HttpResponse> =>
        http.request({
          method: 'GET',
          url,
          headers: this.bearer(token.token),
          timeout_ms: cfg.timeout_ms,
        });

      if (!receipt) {
        const response = await get(
          `${urls.api}/api/v1.0/documents/${encodeURIComponent(reference)}/details`,
        );

        if (response.status === 401) this.forgetTokens();

        return interpretInvoiceDetails(
          response.status,
          response.body,
          reference,
          urls.portal,
        );
      }

      const uuid = receiptUuidOfReference(reference);
      const submission = reference.split(':')[1];

      if (submission) {
        const response = await get(
          `${urls.receipts_api}/api/v1/receiptsubmissions/${encodeURIComponent(submission)}/details`,
        );

        if (response.status === 401) this.forgetTokens();

        return interpretReceiptSubmission(
          response.status,
          response.body,
          uuid,
          reference,
        );
      }

      const response = await get(
        `${urls.receipts_api}/api/v1/receipts/${encodeURIComponent(uuid)}/details`,
      );

      if (response.status === 401) this.forgetTokens();

      return interpretReceiptDetails(response.status, response.body, reference);
    } catch (error) {
      return this.pending(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /* -------------------------------- cancel -------------------------------- */

  async cancel(ctx: StatusContext): Promise<CancelResult> {
    const cfg = parseEgConfig(ctx.settings.config);
    const urls = egUrls(cfg, ctx.settings.environment);
    const http: HttpClient = cfg.mock
      ? new MockEtaClient(cfg.mock_reject)
      : ctx.http;
    const credentials = this.credentialsOf(cfg, ctx.credentials);
    const reference = ctx.document.authority_reference;
    const fail = (code: string, message: string): CancelResult => ({
      cancelled: false,
      messages: [{ code, message, category: 'cancel', severity: 'error' }],
      raw_response: null,
    });

    if (!reference)
      return fail(
        'EG_CANCEL_NO_UUID',
        'ETA has no uuid for this document; there is nothing to cancel there.',
      );

    if (isReceiptReference(reference)) {
      return fail(
        'EG_CANCEL_RECEIPT',
        'An e-receipt cannot be cancelled through the API: issue a return receipt (refund) instead.',
      );
    }

    try {
      const token = await this.token(http, cfg, urls, credentials, 'invoice');

      if (!token.ok) return fail(token.code, token.message);

      const response = await http.request({
        method: 'PUT',
        url: `${urls.api}/api/v1.0/documents/state/${encodeURIComponent(reference)}/state`,
        headers: this.bearer(token.token),
        body: JSON.stringify({
          status: 'cancelled',
          reason: (ctx.reason ?? 'Cancelled by the issuer').slice(0, 300),
        }),
        timeout_ms: cfg.timeout_ms,
      });

      return interpretCancel(response.status, response.body);
    } catch (error) {
      return fail(
        ERR.NETWORK,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /* ---------------------------- connection test ---------------------------- */

  async testConnection(ctx: StatusContext): Promise<ConnectionTestResult> {
    const cfg = parseEgConfig(ctx.settings.config);
    const urls = egUrls(cfg, ctx.settings.environment);
    const details: Record<string, unknown> = {
      environment: ctx.settings.environment,
      id_url: urls.id,
      api_url: urls.api,
      document_mode: cfg.document_mode,
      signer_mode: cfg.signer_mode,
      mock: cfg.mock,
    };

    if (cfg.mock) {
      return {
        ok: true,
        message:
          'Test mode (config.mock = true): an in-memory ETA answers, nothing was contacted.',
        details,
      };
    }

    const http = ctx.http;
    const credentials = ctx.credentials;
    const problems: string[] = [];

    try {
      if (cfg.document_mode !== 'receipt') {
        const token = await this.token(http, cfg, urls, credentials, 'invoice');

        details.invoice_token = token.ok;

        if (!token.ok) problems.push(`e-invoice login: ${token.message}`);
      }

      if (cfg.document_mode !== 'invoice') {
        const token = await this.token(http, cfg, urls, credentials, 'receipt');

        details.receipt_token = token.ok;

        if (!token.ok) problems.push(`e-receipt POS login: ${token.message}`);
      }
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }

    if (cfg.signer_mode === 'pem') {
      try {
        const signer = new PemKeySigner(
          credentials.signer_private_key_pem ?? '',
          credentials.signer_certificate_pem ?? '',
          credentials.signer_key_passphrase,
        );
        const days = Math.floor(
          (signer.certificate.valid_to.getTime() - Date.now()) / 86400000,
        );

        details.certificate_subject = signer.certificate.subject;
        details.certificate_issuer = signer.certificate.issuer;
        details.valid_to = signer.certificate.valid_to.toISOString();
        details.days_left = days;

        if (days < 0) problems.push('The eSeal certificate has expired.');
      } catch (error) {
        problems.push(
          `eSeal: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else if (cfg.signer_mode === 'external') {
      details.signer_url = cfg.signer_url;
      details.signer_note =
        'The external signing service is not called by the test (it would use the token).';
    }

    return {
      ok: problems.length === 0,
      message:
        problems.length === 0
          ? 'ETA accepted the credentials and the signer is configured.'
          : problems.join(' '),
      details,
    };
  }
}
