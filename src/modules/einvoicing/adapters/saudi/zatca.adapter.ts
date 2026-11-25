import { createPrivateKey, createPublicKey } from 'crypto';

import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import type { HttpClient, HttpResponse } from '../../common/http-client';
import { ERR } from '../../einvoicing.constants';
import type {
  AdapterSettings,
  BuiltDocument,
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

import { invoiceHash } from './sa-c14n';
import {
  baseUrlOf,
  parseSaConfig,
  SA_CONFIG_FIELDS,
  SA_CREDENTIAL_FIELDS,
  validateSaSettings,
} from './sa-config';
import type { SaConfig } from './sa-config';
import { buildSaInvoice, SA_SEED_PIH, toBuiltDocument } from './sa-document';
import { MockZatcaClient } from './sa-mock';
import { extractQr, interpretSaResponse } from './sa-response';
import type { SaEndpoint } from './sa-response';
import { loadCertificate } from './sa-sign';
import type { SaCertificate } from './sa-sign';

/*
 * Saudi Arabia - ZATCA Fatoora, Phase 2 (integration).
 *
 *   simplified (B2C, e.g. a restaurant receipt)  signed locally, QR printed at once,
 *                                                reported within 24 hours:
 *                                                POST {base}/invoices/reporting/single
 *   standard (B2B, buyer with a VAT number)      cleared before it is given to the buyer:
 *                                                POST {base}/invoices/clearance/single
 *                                                header Clearance-Status: 1
 *   headers  Accept-Version: V2, Accept-Language, Authorization: Basic base64(CSID:secret)
 *   body     { invoiceHash, uuid, invoice: base64(signed XML) }
 *
 * One hash chain (ICV + PIH) per environment, kept in ein_hash_chain by the core.
 */

export const SA_ACCEPT_VERSION = 'V2';

export function basicAuth(token: string, secret: string): string {
  return `Basic ${Buffer.from(`${token}:${secret}`, 'utf8').toString('base64')}`;
}

/* 01 = standard (cleared), 02 = simplified (reported) - the first two characters of the type code name */
export function endpointOf(xml: string): SaEndpoint {
  return /<cbc:InvoiceTypeCode[^>]*\sname="01/.test(xml)
    ? 'clearance'
    : 'reporting';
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

export function chainKeyOf(settings: AdapterSettings): string {
  const cfg = parseSaConfig(settings.config, settings.environment);

  return cfg.mock ? 'mock' : cfg.stage;
}

export function requestHeaders(
  cfg: SaConfig,
  authorization: string | null,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    'Accept-Version': SA_ACCEPT_VERSION,
    'Accept-Language': cfg.accept_language,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...extra,
  };

  if (authorization) headers.Authorization = authorization;

  return headers;
}

@Injectable()
export class ZatcaAdapter implements EinvoiceAdapter {
  readonly countryCode = 'SA';
  readonly displayName = 'Saudi Arabia - ZATCA Fatoora (Phase 2)';
  readonly implemented = true;
  readonly usesIcv = true;
  readonly hashChain: HashChainSpec = {
    seed_hash: SA_SEED_PIH,
    key: chainKeyOf,
  };
  /* a rejected document is re-issued with a new UUID and a new ICV (ZATCA: never re-use them) */
  readonly newIdentityOnResubmit = true;

  requiredCredentialFields(): FieldSpec[] {
    return SA_CREDENTIAL_FIELDS;
  }

  configFields(): FieldSpec[] {
    return SA_CONFIG_FIELDS;
  }

  validateSettings(
    settings: AdapterSettings,
    credentials: Record<string, string>,
  ): SettingsValidation {
    const errors = validateSaSettings(settings, credentials);

    return { ok: errors.length === 0, errors };
  }

  buildDocument(
    input: NeutralInvoice,
    settings: AdapterSettings,
    credentials?: Record<string, string>,
  ): BuiltDocument {
    const cfg = parseSaConfig(settings.config, settings.environment);
    const privateKey = credentials?.private_key;
    const token = credentials?.production_certificate;

    if (!privateKey || !token) {
      throw new UnprocessableEntityException({
        code: ERR.CREDENTIALS_MISSING,
        message:
          'The device key and the production CSID are missing: finish the ZATCA onboarding.',
      });
    }

    let certificate: SaCertificate;

    try {
      certificate = loadCertificate(token);
    } catch (error) {
      throw new UnprocessableEntityException({
        code: ERR.SETTINGS_INVALID,
        message: `The production CSID cannot be read: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    const built = buildSaInvoice(
      input,
      cfg,
      { certificate, private_key_pem: privateKey },
      { previous_hash: input.previous_hash ?? '' },
    );

    return toBuiltDocument(built);
  }

  private post(
    http: HttpClient,
    cfg: SaConfig,
    path: string,
    headers: Record<string, string>,
    body: string,
  ): Promise<HttpResponse> {
    return http.request({
      method: 'POST',
      url: `${baseUrlOf(cfg)}${path}`,
      headers,
      body,
      timeout_ms: cfg.timeout_ms,
    });
  }

  async submit(ctx: SubmitContext): Promise<SubmitResult> {
    const cfg = parseSaConfig(ctx.settings.config, ctx.settings.environment);
    const http: HttpClient = cfg.mock
      ? new MockZatcaClient(cfg.mock_result)
      : ctx.http;
    const token = ctx.credentials.production_certificate;
    const secret = ctx.credentials.production_secret;

    if (!token || !secret) {
      return {
        outcome: 'transient_error',
        http_status: null,
        authority_reference: null,
        qr_payload: null,
        messages: [
          {
            code: ERR.CREDENTIALS_MISSING,
            message:
              'The production CSID is missing: finish the ZATCA onboarding.',
            category: 'config',
            severity: 'error',
          },
        ],
        raw_response: null,
      };
    }

    const xml = ctx.built.content;
    let hash: string;

    try {
      hash = invoiceHash(xml);
    } catch (error) {
      return sendError(error);
    }

    const endpoint = endpointOf(xml);
    const authorization = basicAuth(token, secret);
    const body = JSON.stringify({
      invoiceHash: hash,
      uuid: ctx.document.uuid,
      invoice: Buffer.from(xml, 'utf8').toString('base64'),
    });
    const responseContext = {
      endpoint,
      invoice_hash: hash,
      own_qr: extractQr(xml),
    };

    try {
      if (endpoint === 'reporting') {
        const response = await this.post(
          http,
          cfg,
          '/invoices/reporting/single',
          requestHeaders(cfg, authorization),
          body,
        );

        return interpretSaResponse(
          responseContext,
          response.status,
          response.body,
        );
      }

      const response = await this.post(
        http,
        cfg,
        '/invoices/clearance/single',
        requestHeaders(cfg, authorization, { 'Clearance-Status': '1' }),
        body,
      );

      if (response.status !== 303) {
        return interpretSaResponse(
          responseContext,
          response.status,
          response.body,
        );
      }

      /* clearance is switched off for this taxpayer: the same document is reported instead */
      const reported = await this.post(
        http,
        cfg,
        '/invoices/reporting/single',
        requestHeaders(cfg, authorization),
        body,
      );

      return interpretSaResponse(
        { ...responseContext, endpoint: 'reporting' },
        reported.status,
        reported.body,
      );
    } catch (error) {
      return sendError(error);
    }
  }

  /*
   * ZATCA has no ping endpoint. This check is local: the stored key and
   * production certificate parse, belong together and are not expired. Nothing
   * is sent.
   */
  testConnection(ctx: StatusContext): Promise<ConnectionTestResult> {
    const cfg = parseSaConfig(ctx.settings.config, ctx.settings.environment);
    const details: Record<string, unknown> = {
      environment: cfg.stage,
      base_url: baseUrlOf(cfg),
      mock: cfg.mock,
    };
    const finish = (
      ok: boolean,
      message: string,
    ): Promise<ConnectionTestResult> =>
      Promise.resolve({ ok, message, details });

    try {
      const privateKey = ctx.credentials.private_key;
      const token = ctx.credentials.production_certificate;

      if (!privateKey || !token) {
        return finish(
          false,
          'The device key or the production CSID is missing: finish the onboarding.',
        );
      }

      const certificate = loadCertificate(token);
      const keyDer = createPublicKey(createPrivateKey(privateKey)).export({
        type: 'spki',
        format: 'der',
      });
      const days = Math.floor(
        (certificate.valid_to.getTime() - Date.now()) / 86400000,
      );

      details.certificate_subject = certificate.subject;
      details.certificate_issuer = certificate.issuer_name;
      details.valid_to = certificate.valid_to.toISOString();
      details.days_left = days;
      details.key_matches_certificate = keyDer.equals(
        certificate.public_key_der,
      );
      details.compliance_checks = ctx.settings.config.compliance_checks ?? null;

      if (!keyDer.equals(certificate.public_key_der)) {
        return finish(
          false,
          'The device key does not belong to the production certificate.',
        );
      }

      if (days < 0) {
        return finish(
          false,
          'The production certificate has expired: renew the CSID.',
        );
      }

      return finish(
        true,
        cfg.mock
          ? 'Test mode: key and certificate are consistent; nothing is sent to ZATCA.'
          : `Key and production certificate are consistent (${String(days)} days left). ZATCA has no ping endpoint, nothing was sent.`,
      );
    } catch (error) {
      return finish(
        false,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}
