import { HttpException } from '@nestjs/common';

import type {
  DocumentKind,
  DocumentStatus,
  Environment,
  SourceType,
} from '../einvoicing.constants';

export interface SettingsRow {
  country_code: string;
  enabled: boolean;
  environment: Environment;
  credentials_enc: string | null;
  config: Record<string, unknown>;
  enabled_at: Date | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface DocumentRow {
  id: string;
  source_type: SourceType;
  source_id: string;
  branch_id: string;
  country_code: string;
  document_kind: DocumentKind;
  local_number: string;
  uuid: string;
  icv: number | null;
  status: DocumentStatus;
  submission_attempts: number;
  auto_attempts: number;
  next_attempt_at: Date | null;
  claimed_until: Date | null;
  last_error_code: string | null;
  last_error_message: string | null;
  request_payload: string | null;
  response_payload: unknown;
  authority_reference: string | null;
  qr_payload: string | null;
  /* true when qr_payload is the legal QR (authority answer or adapter-computed) */
  qr_is_final: boolean;
  currency_code: string | null;
  net_amount: string | null;
  tax_amount: string | null;
  total_amount: string | null;
  ref_document_id: string | null;
  /* hash chain adapters (Saudi): hash of the built document; deadline_at = report by this instant */
  document_hash: string | null;
  deadline_at: Date | null;
  submitted_at: Date | null;
  accepted_at: Date | null;
  created_at: Date;
  updated_at: Date | null;
}

/* one hash chain (ICV counter + hash of the last document), row locked while a document is built */
export interface ChainRow {
  country_code: string;
  chain_key: string;
  /* bigint comes back from pg as a string */
  last_icv: string | number;
  last_hash: string;
  updated_at: Date | null;
}

/* the list/detail view: the bulky payloads are only in the detail */
export type DocumentSummary = Omit<
  DocumentRow,
  'request_payload' | 'response_payload' | 'claimed_until'
>;

export interface AttemptRow {
  id: string;
  document_id: string;
  attempt_no: number;
  started_at: Date;
  finished_at: Date | null;
  outcome: string | null;
  http_status: number | null;
  error_code: string | null;
  error_message: string | null;
  response_excerpt: string | null;
}

/* a code + message pair read from any thrown Nest exception */
export interface ErrorInfo {
  code: string;
  message: string;
  details: unknown;
}

export function errorInfo(error: unknown, fallbackCode: string): ErrorInfo {
  if (error instanceof HttpException) {
    const response = error.getResponse();

    if (typeof response === 'object') {
      const body = response as Record<string, unknown>;
      const code = typeof body.code === 'string' ? body.code : fallbackCode;
      const message =
        typeof body.message === 'string' ? body.message : error.message;

      return { code, message, details: body.errors ?? null };
    }

    return { code: fallbackCode, message: error.message, details: null };
  }

  return {
    code: fallbackCode,
    message: error instanceof Error ? error.message : String(error),
    details: null,
  };
}

/*
 * Thrown by the build phase when the document cannot be built YET (for
 * example a credit note whose original invoice is not accepted by the
 * authority). The document stays pending; it does not use up an attempt.
 */
export class DeferredError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly delaySeconds: number,
  ) {
    super(message);
  }
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
}

export function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function toDateString(value: string | Date): string {
  return value instanceof Date
    ? value.toISOString().slice(0, 10)
    : value.slice(0, 10);
}
