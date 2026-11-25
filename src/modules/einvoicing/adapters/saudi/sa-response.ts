import { asRecord, asString } from '../../common/ein-types';
import type { AdapterMessage, SubmitResult } from '../adapter.types';

/*
 * ZATCA answers -> SubmitResult. Pure, exported for the specs.
 *
 *   200   accepted (validationResults.status PASS)
 *   202   accepted WITH warnings (status WARNING) - the invoice is valid, the warnings are kept
 *   303   clearance is switched off for this taxpayer (the adapter then reports)
 *   400   rejected: errorMessages must be fixed; the document is never resent as is
 *         (422 is handled the same way)
 *   401   transient: bad or expired CSID / secret, the owner fixes the credentials
 *   409   duplicate (UUID / hash already received)
 *   408 425 429 5xx and network errors: transient
 *
 * The JSON layout (validationResults, reportingStatus, clearanceStatus,
 * clearedInvoice) is the one of the ZATCA Developer Portal Swagger as reported
 * by the sample responses of the vendor guides; ZATCA's own Swagger could not be
 * fetched, see NOTES.md.
 */

export type SaEndpoint = 'reporting' | 'clearance' | 'compliance_invoice';

export interface SaResponseContext {
  endpoint: SaEndpoint;
  /* base64 invoice hash, kept as the authority reference */
  invoice_hash: string;
  /* the QR code of the document we signed (tags 1-9 for simplified) */
  own_qr: string | null;
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return null;
  }
}

function listOf(
  value: unknown,
  severity: AdapterMessage['severity'],
): AdapterMessage[] {
  if (!Array.isArray(value)) return [];

  const messages: AdapterMessage[] = [];

  for (const item of value as unknown[]) {
    const rec = asRecord(item);

    if (!rec) continue;

    messages.push({
      code: asString(rec.code) ?? 'SA_UNKNOWN',
      message: asString(rec.message) ?? 'No message.',
      category: asString(rec.category) ?? asString(rec.type),
      severity,
    });
  }

  return messages;
}

/* top level API errors: { errors: [...] } or { code, message } or { errorCode, errorMessage } */
function apiErrors(root: Record<string, unknown> | null): AdapterMessage[] {
  if (!root) return [];

  const fromList = listOf(root.errors, 'error');

  if (fromList.length > 0) return fromList;

  const message =
    asString(root.message) ??
    asString(root.errorMessage) ??
    asString(root.error);

  if (!message) return [];

  return [
    {
      code: asString(root.code) ?? asString(root.errorCode) ?? 'SA_API_ERROR',
      message,
      category: asString(root.category) ?? asString(root.errorCategory),
      severity: 'error',
    },
  ];
}

/* every error message of an answer of the onboarding endpoints (or of a document endpoint) */
export function answerMessages(body: string): AdapterMessage[] {
  const root = asRecord(parseJson(body));
  const results = asRecord(root?.validationResults);

  return [...apiErrors(root), ...listOf(results?.errorMessages, 'error')];
}

/* the base64 QR of a (cleared) ZATCA document, whatever prefix its elements use */
export function extractQr(xml: string): string | null {
  const match =
    /<(?:\w+:)?ID>QR<\/(?:\w+:)?ID>[\s\S]*?<(?:\w+:)?EmbeddedDocumentBinaryObject[^>]*>([^<]+)</.exec(
      xml,
    );

  return match ? match[1].trim() : null;
}

function transient(
  status: number,
  code: string,
  message: string,
  raw: unknown,
): SubmitResult {
  return {
    outcome: 'transient_error',
    http_status: status,
    authority_reference: null,
    qr_payload: null,
    messages: [{ code, message, category: 'network', severity: 'error' }],
    raw_response: raw,
  };
}

export function interpretSaResponse(
  ctx: SaResponseContext,
  status: number,
  body: string,
): SubmitResult {
  const json = parseJson(body);
  const root = asRecord(json);
  const raw: unknown = json ?? body.slice(0, 2000);
  const results = asRecord(root?.validationResults);
  const errors = [
    ...listOf(results?.errorMessages, 'error'),
    ...(results ? [] : apiErrors(root)),
  ];
  const warnings = listOf(results?.warningMessages, 'warning');
  const infos = listOf(results?.infoMessages, 'info');
  const validation = asString(results?.status)?.toUpperCase() ?? null;
  const final =
    asString(root?.clearanceStatus)?.toUpperCase() ??
    asString(root?.reportingStatus)?.toUpperCase() ??
    null;

  if (status === 401 || status === 403) {
    return transient(
      status,
      'EIN_AUTH_FAILED',
      'ZATCA refused the CSID / secret (expired, revoked or wrong environment). Onboard the unit again.',
      raw,
    );
  }

  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return transient(
      status,
      'EIN_AUTHORITY_UNAVAILABLE',
      `ZATCA answered HTTP ${String(status)}.`,
      raw,
    );
  }

  if (status === 303) {
    return {
      outcome: 'rejected',
      http_status: status,
      authority_reference: null,
      qr_payload: null,
      messages: [
        {
          code: 'SA_CLEARANCE_DISABLED',
          message:
            'Clearance is switched off for this taxpayer: the document must be reported instead.',
          category: 'clearance',
          severity: 'error',
        },
      ],
      raw_response: raw,
    };
  }

  if (status === 409) {
    const duplicate: AdapterMessage = {
      code: 'SA_DUPLICATE',
      message:
        ctx.endpoint === 'clearance'
          ? 'ZATCA already received this invoice (duplicate). Fetch the cleared copy from the Fatoora portal; do NOT resubmit it as a new document.'
          : 'ZATCA already received this invoice (duplicate): treated as reported.',
      category: 'duplicate',
      severity: ctx.endpoint === 'clearance' ? 'error' : 'warning',
    };

    if (ctx.endpoint === 'clearance') {
      return {
        outcome: 'rejected',
        http_status: status,
        authority_reference: ctx.invoice_hash,
        qr_payload: null,
        messages: [duplicate, ...errors],
        raw_response: raw,
      };
    }

    return {
      outcome: 'accepted',
      http_status: status,
      authority_reference: ctx.invoice_hash,
      qr_payload: ctx.own_qr,
      messages: [duplicate, ...warnings],
      raw_response: raw,
    };
  }

  const ok = status === 200 || status === 202;
  const refused =
    errors.length > 0 ||
    validation === 'ERROR' ||
    final === 'NOT_REPORTED' ||
    final === 'NOT_CLEARED';

  if (ok && !refused) {
    let qr = ctx.own_qr;
    const cleared = asString(root?.clearedInvoice);

    if (ctx.endpoint === 'clearance' && cleared) {
      qr = extractQr(Buffer.from(cleared, 'base64').toString('utf8')) ?? qr;
    }

    const messages = [...warnings, ...infos];

    if (ctx.endpoint === 'clearance' && !cleared) {
      messages.push({
        code: 'SA_CLEARED_COPY_MISSING',
        message: 'ZATCA cleared the invoice but returned no clearedInvoice.',
        category: 'response',
        severity: 'warning',
      });
    }

    return {
      outcome: 'accepted',
      http_status: status,
      authority_reference: ctx.invoice_hash,
      qr_payload: qr,
      messages,
      raw_response: raw,
    };
  }

  const fallback: AdapterMessage = {
    code: 'EIN_REJECTED',
    message: `ZATCA rejected the document (HTTP ${String(status)}).`,
    category: 'response',
    severity: 'error',
  };

  return {
    outcome: 'rejected',
    http_status: status,
    authority_reference: null,
    qr_payload: null,
    messages: [...(errors.length > 0 ? errors : [fallback]), ...warnings],
    raw_response: raw,
  };
}
