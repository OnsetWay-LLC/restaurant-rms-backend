import { asRecord, asString } from '../../common/ein-types';
import { ERR } from '../../einvoicing.constants';
import type {
  AdapterMessage,
  CancelResult,
  SubmitResult,
} from '../adapter.types';

import { invoiceShareUrl } from './eg-document';
import type { EgKind } from './eg-document';

/*
 * Egypt (ETA) - what the services answered -> the adapter's results. Pure.
 *
 * [OFF: sdk.invoicing.eta.gov.eg]
 *   token         200 { access_token, token_type: Bearer, expires_in: 3600, scope } /
 *                 400 { error: invalid_request | invalid_client | invalid_grant | unauthorized_client |
 *                       unsupported_grant_type | invalid_scope (+ invalid_posserial ... for a POS), error_description }
 *   submit        202 { submissionUUID, acceptedDocuments[{uuid, longId, internalId | receiptNumber}],
 *                       rejectedDocuments[{internalId | receiptNumber, uuid?, error}] }
 *                 400 BadStructure | MaximumSizeExceeded, 403 IncorrectSubmitter | Forbidden,
 *                 422 DuplicateSubmission (same payload within 10 minutes), 429 throttling
 *   document      GET /api/v1.0/documents/{uuid}/details -> status submitted | valid | invalid | rejected | cancelled,
 *                 longId, validationResults.validationSteps[{name, status, error}]
 *   receipt batch GET /api/v1/receiptsubmissions/{submissionUuid}/details -> status InProgress | Valid | Invalid,
 *                 receipts[{uuid, status Valid | Invalid | Cancelled, longId, errors[{stepName, error}]}], submissionErrors[]
 *   cancel        PUT /api/v1.0/documents/state/{uuid}/state { status: cancelled, reason } -> 200;
 *                 400 OperationPeriodOver | IncorrectState | ActiveReferencingDocuments | TryingToCancelFreezedDocument, 403 Forbidden
 * The error object is { code, message, target, propertyPath?, details[] }.
 */

export function parseJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return null;
  }
}

const MAX_MESSAGES = 40;

/* an ETA error object and its details, flattened */
export function errorMessages(
  node: unknown,
  fallbackCode: string,
  depth = 0,
): AdapterMessage[] {
  const record = asRecord(node);

  if (!record || depth > 4) return [];

  /* the standard envelope is { error: {...} } */
  const inner = asRecord(record.error);

  if (inner && depth === 0) return errorMessages(inner, fallbackCode, depth);

  const messages: AdapterMessage[] = [];
  const code =
    asString(record.code) ?? asString(record.errorCode) ?? fallbackCode;
  const text =
    asString(record.message) ??
    asString(record.error) ??
    asString(record.errorDescription);
  const target =
    asString(record.target) ??
    asString(record.propertyPath) ??
    asString(record.stepName);
  const details = Array.isArray(record.details)
    ? (record.details as unknown[])
    : [];

  if (text) {
    messages.push({
      code,
      message: text.slice(0, 1000),
      category: target,
      severity: 'error',
    });
  }

  for (const detail of details) {
    messages.push(...errorMessages(detail, fallbackCode, depth + 1));
  }

  return messages.slice(0, MAX_MESSAGES);
}

function genericRejection(status: number, label: string): AdapterMessage {
  return {
    code: ERR.REJECTED,
    message: `${label} rejected the document (HTTP ${String(status)}).`,
    category: 'response',
    severity: 'error',
  };
}

function networkResult(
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
    messages: [{ code, message, category: 'network', severity: 'error' }],
    raw_response: raw,
  };
}

/* ------------------------------- token ------------------------------- */

export type TokenResult =
  | { ok: true; token: string; expires_in: number }
  | {
      ok: false;
      status: number | null;
      auth: boolean;
      code: string;
      message: string;
    };

export function interpretTokenResponse(
  status: number,
  body: string,
): TokenResult {
  const json = parseJson(body);
  const record = asRecord(json);
  const token = asString(record?.access_token);

  if (status >= 200 && status < 300 && token) {
    const expires = Number(record?.expires_in);

    return {
      ok: true,
      token,
      expires_in: Number.isFinite(expires) && expires > 0 ? expires : 3600,
    };
  }

  const error = asString(record?.error);
  const description = asString(record?.error_description);

  if (status === 400 || status === 401 || status === 403) {
    return {
      ok: false,
      status,
      auth: true,
      code: ERR.AUTH_FAILED,
      message: `ETA refused the credentials${error ? ` (${error})` : ''}${description ? `: ${description}` : ''}.`,
    };
  }

  return {
    ok: false,
    status,
    auth: false,
    code: 'EIN_AUTHORITY_UNAVAILABLE',
    message: `The ETA identity service answered HTTP ${String(status)}.`,
  };
}

export function tokenFailure(
  result: Extract<TokenResult, { ok: false }>,
): SubmitResult {
  return networkResult(result.status, result.code, result.message, null);
}

/* ------------------------------- submit ------------------------------- */

export interface SubmitInfo {
  kind: EgKind;
  /* our key in the submission: internalID (invoice) / receiptNumber (receipt) */
  own_id: string;
  /* the receipt uuid we computed (receipts) */
  receipt_uuid: string | null;
}

function entriesOf(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];

  const out: Record<string, unknown>[] = [];

  for (const item of value as unknown[]) {
    const rec = asRecord(item);

    if (rec) out.push(rec);
  }

  return out;
}

export function interpretSubmission(
  info: SubmitInfo,
  status: number,
  body: string,
): SubmitResult {
  const json = parseJson(body);
  const root = asRecord(json);
  const raw: unknown = json ?? body.slice(0, 2000);
  const errors = errorMessages(root, 'EG_ERROR');
  const code = asString(asRecord(root?.error)?.code) ?? asString(root?.code);

  if (status === 401) {
    return networkResult(
      status,
      ERR.AUTH_FAILED,
      'ETA refused the access token (expired or invalid).',
      raw,
    );
  }

  if (status === 403) {
    return {
      ...networkResult(
        status,
        ERR.AUTH_FAILED,
        `ETA refused the submitter${code ? ` (${code})` : ''}: the system must be registered / authorised for this taxpayer in the ETA portal.`,
        raw,
      ),
      messages: [
        {
          code: ERR.AUTH_FAILED,
          message: `ETA refused the submitter${code ? ` (${code})` : ''}: the system must be registered / authorised for this taxpayer in the ETA portal.`,
          category: 'auth',
          severity: 'error',
        },
        ...errors,
      ],
    };
  }

  if (status === 422 && code === 'DuplicateSubmission') {
    return networkResult(
      status,
      'EG_DUPLICATE_SUBMISSION',
      'ETA saw an identical submission in the last 10 minutes; waiting before the next attempt.',
      raw,
    );
  }

  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return networkResult(
      status,
      'EIN_AUTHORITY_UNAVAILABLE',
      `ETA answered HTTP ${String(status)}.`,
      raw,
    );
  }

  if (status >= 200 && status < 300) {
    const rejected = entriesOf(
      root?.rejectedDocuments ?? root?.rejectedReceipts,
    );
    const accepted = entriesOf(
      root?.acceptedDocuments ?? root?.acceptedReceipts,
    );

    if (rejected.length > 0) {
      const messages = rejected.flatMap((entry) =>
        errorMessages(
          entry.error ?? entry,
          info.kind === 'receipt' ? 'EG_RECEIPT_ERROR' : 'EG_INVOICE_ERROR',
        ),
      );

      return {
        outcome: 'rejected',
        http_status: status,
        authority_reference: null,
        qr_payload: null,
        messages:
          messages.length > 0 ? messages : [genericRejection(status, 'ETA')],
        raw_response: raw,
      };
    }

    const first = accepted[0];

    if (first) {
      const uuid = asString(first.uuid) ?? info.receipt_uuid;
      const submission =
        asString(root?.submissionUUID) ?? asString(root?.submissionUuid);

      return {
        outcome: 'pending',
        http_status: status,
        authority_reference:
          info.kind === 'receipt' && uuid && submission
            ? `${uuid}:${submission}`
            : uuid,
        qr_payload: null,
        messages: [
          {
            code: 'EG_RECEIVED',
            message:
              'ETA received the document; validation is not complete yet (HTTP 202).',
            category: 'response',
            severity: 'info',
          },
        ],
        raw_response: raw,
      };
    }

    return networkResult(
      status,
      'EG_EMPTY_RESPONSE',
      'ETA answered without accepted or rejected documents.',
      raw,
    );
  }

  return {
    outcome: 'rejected',
    http_status: status,
    authority_reference: null,
    qr_payload: null,
    messages: errors.length > 0 ? errors : [genericRejection(status, 'ETA')],
    raw_response: raw,
  };
}

/* ------------------------------- status ------------------------------- */

function stillPending(
  status: number | null,
  message: string,
  raw: unknown,
): SubmitResult {
  return {
    outcome: 'pending',
    http_status: status,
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
    raw_response: raw,
  };
}

/* GET /api/v1.0/documents/{uuid}/details; never transient_error: that would re-send the document */
export function interpretInvoiceDetails(
  status: number,
  body: string,
  uuid: string,
  portal: string,
): SubmitResult {
  const json = parseJson(body);
  const root = asRecord(json);
  const raw: unknown = json ?? body.slice(0, 2000);

  if (status < 200 || status >= 300) {
    return stillPending(
      status,
      `The status of the document could not be read yet (HTTP ${String(status)}).`,
      raw,
    );
  }

  const state = (asString(root?.status) ?? '').toLowerCase();

  if (state === 'valid') {
    const longId = asString(root?.longId);

    return {
      outcome: 'accepted',
      http_status: status,
      authority_reference: uuid,
      qr_payload: longId ? invoiceShareUrl(portal, uuid, longId) : null,
      messages: longId
        ? []
        : [
            {
              code: 'EIN_QR_MISSING',
              message:
                'ETA validated the document but returned no longId, so no QR link can be built.',
              category: 'response',
              severity: 'warning',
            },
          ],
      raw_response: raw,
    };
  }

  if (state === 'invalid' || state === 'rejected' || state === 'cancelled') {
    const results = asRecord(root?.validationResults);
    const steps = entriesOf(results?.validationSteps);
    const messages = steps
      .filter(
        (step) => (asString(step.status) ?? '').toLowerCase() === 'invalid',
      )
      .flatMap((step) => errorMessages(step.error, 'EG_VALIDATION'));

    return {
      outcome: 'rejected',
      http_status: status,
      authority_reference: uuid,
      qr_payload: null,
      messages:
        messages.length > 0
          ? messages
          : [
              {
                code:
                  state === 'cancelled' ? 'EG_CANCELLED_AT_ETA' : ERR.REJECTED,
                message: `ETA set the document to ${state}.`,
                category: 'status',
                severity: 'error',
              },
            ],
      raw_response: raw,
    };
  }

  return stillPending(
    status,
    `ETA status of the document: ${state || 'unknown'}.`,
    raw,
  );
}

/* GET /api/v1/receiptsubmissions/{submission}/details */
export function interpretReceiptSubmission(
  status: number,
  body: string,
  receiptUuid: string,
  reference: string,
): SubmitResult {
  const json = parseJson(body);
  const root = asRecord(json);
  const raw: unknown = json ?? body.slice(0, 2000);

  if (status < 200 || status >= 300) {
    return stillPending(
      status,
      `The status of the receipt could not be read yet (HTTP ${String(status)}).`,
      raw,
    );
  }

  const receipts = entriesOf(root?.receipts);
  const mine = receipts.find((r) => asString(r.uuid) === receiptUuid);

  if (mine) {
    const state = (asString(mine.status) ?? '').toLowerCase();

    if (state === 'valid') {
      return {
        outcome: 'accepted',
        http_status: status,
        authority_reference: reference,
        qr_payload: null,
        messages: [],
        raw_response: raw,
      };
    }

    if (state === 'invalid' || state === 'cancelled') {
      const messages = entriesOf(mine.errors).flatMap((entry) =>
        errorMessages(entry.error ?? entry, 'EG_RECEIPT_ERROR'),
      );

      return {
        outcome: 'rejected',
        http_status: status,
        authority_reference: null,
        qr_payload: null,
        messages:
          messages.length > 0
            ? messages
            : [
                {
                  code:
                    state === 'cancelled'
                      ? 'EG_CANCELLED_AT_ETA'
                      : ERR.REJECTED,
                  message: `ETA set the receipt to ${state}.`,
                  category: 'status',
                  severity: 'error',
                },
              ],
        raw_response: raw,
      };
    }
  }

  const submissionErrors = entriesOf(root?.submissionErrors).flatMap((entry) =>
    errorMessages(entry, 'EG_SUBMISSION_ERROR'),
  );

  if (
    (asString(root?.status) ?? '').toLowerCase() === 'invalid' &&
    submissionErrors.length > 0
  ) {
    return {
      outcome: 'rejected',
      http_status: status,
      authority_reference: null,
      qr_payload: null,
      messages: submissionErrors,
      raw_response: raw,
    };
  }

  return stillPending(
    status,
    `ETA status of the receipt submission: ${asString(root?.status) ?? 'unknown'}.`,
    raw,
  );
}

/* GET /api/v1/receipts/{uuid}/details (fallback when the submission uuid is unknown) */
export function interpretReceiptDetails(
  status: number,
  body: string,
  reference: string,
): SubmitResult {
  const json = parseJson(body);
  const root = asRecord(json);
  const raw: unknown = json ?? body.slice(0, 2000);

  if (status < 200 || status >= 300) {
    return stillPending(
      status,
      `The receipt is not visible at ETA yet (HTTP ${String(status)}).`,
      raw,
    );
  }

  const state = (asString(asRecord(root?.receipt)?.status) ?? '').toLowerCase();

  if (state === 'valid') {
    return {
      outcome: 'accepted',
      http_status: status,
      authority_reference: reference,
      qr_payload: null,
      messages: [],
      raw_response: raw,
    };
  }

  if (state === 'cancelled') {
    return {
      outcome: 'rejected',
      http_status: status,
      authority_reference: null,
      qr_payload: null,
      messages: [
        {
          code: 'EG_CANCELLED_AT_ETA',
          message: 'ETA set the receipt to cancelled.',
          category: 'status',
          severity: 'error',
        },
      ],
      raw_response: raw,
    };
  }

  return stillPending(
    status,
    `ETA status of the receipt: ${state || 'unknown'}.`,
    raw,
  );
}

/* ------------------------------- cancel ------------------------------- */

export function interpretCancel(status: number, body: string): CancelResult {
  const json = parseJson(body);
  const raw: unknown = json ?? body.slice(0, 2000);

  if (status >= 200 && status < 300) {
    return { cancelled: true, messages: [], raw_response: raw };
  }

  const messages = errorMessages(json, 'EG_CANCEL_ERROR');

  return {
    cancelled: false,
    messages:
      messages.length > 0
        ? messages
        : [
            {
              code: 'EG_CANCEL_ERROR',
              message: `ETA refused the cancellation (HTTP ${String(status)}).`,
              category: 'cancel',
              severity: 'error',
            },
          ],
    raw_response: raw,
  };
}
