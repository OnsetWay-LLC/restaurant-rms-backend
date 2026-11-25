export const APP = 'app';

export const DOCUMENT_STATUSES = [
  'draft',
  'pending',
  'submitted',
  'accepted',
  'rejected',
  'failed',
  'cancelled',
] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export const SOURCE_TYPES = [
  'pos_invoice',
  'pos_refund',
  'sal_invoice',
  'sal_credit_note',
  /* a posted SAL invoice that was voided after it was accepted: full credit note */
  'sal_invoice_void',
] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export const DOCUMENT_KINDS = ['invoice', 'credit_note'] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export const ENVIRONMENTS = ['sandbox', 'production'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

/* a source type always produces the same kind of document */
export const SOURCE_KIND: Record<SourceType, DocumentKind> = {
  pos_invoice: 'invoice',
  pos_refund: 'credit_note',
  sal_invoice: 'invoice',
  sal_credit_note: 'credit_note',
  sal_invoice_void: 'credit_note',
};

/*
 * retry policy of the background job (BR-EIV-05: 30 s doubling up to 30 min,
 * 8 attempts). The values are the DEFAULTS of ein_policy (editable through
 * PUT /einvoicing/policy), not hard limits.
 */
export const DEFAULT_MAX_ATTEMPTS = 8;
export const BACKOFF_BASE_SECONDS = 30;
export const BACKOFF_MAX_SECONDS = 30 * 60;
/* archive retention (BR-EIV-11): years, per country in ein_policy.retention_by_country */
export const DEFAULT_RETENTION_YEARS = 5;
/* a claim on a document expires after this many seconds (crash safety) */
export const CLAIM_SECONDS = 300;

/*
 * QR placeholder. Until the authority returns the real QR the printed invoice
 * shows this text: deterministic, obviously not a legal QR.
 *   PENDING-EINV|<country>|<local number>|<document uuid, else the sale id>
 */
export const QR_PLACEHOLDER_PREFIX = 'PENDING-EINV';
export const QR_PLACEHOLDER_SEPARATOR = '|';

/* credit notes of one invoice may exceed it by this much (authority rounding) */
export const CREDIT_TOLERANCE = '0.05';
/* a sale younger than this and without a document is still on its way (hook / sweep) */
export const ORIGINAL_QUEUE_GRACE_MINUTES = 120;
/* waiting for an original that failed / was rejected: look again later */
export const ORIGINAL_FAILED_DEFER_SECONDS = 3600;

export const ERR = {
  COUNTRY_UNKNOWN: 'EIN_COUNTRY_UNKNOWN',
  COUNTRY_NOT_IMPLEMENTED: 'EIN_COUNTRY_NOT_IMPLEMENTED',
  NOT_ENABLED: 'EIN_NOT_ENABLED',
  SETTINGS_INVALID: 'EIN_SETTINGS_INVALID',
  SECRET_KEY_MISSING: 'EIN_SECRET_KEY_MISSING',
  DOCUMENT_NOT_FOUND: 'EIN_DOCUMENT_NOT_FOUND',
  SOURCE_NOT_FOUND: 'EIN_SOURCE_NOT_FOUND',
  SOURCE_NOT_READY: 'EIN_SOURCE_NOT_READY',
  DOCUMENT_EXISTS: 'EIN_DOCUMENT_EXISTS',
  DOCUMENT_ACCEPTED_IMMUTABLE: 'EIN_DOCUMENT_ACCEPTED_IMMUTABLE',
  DOCUMENT_STATE_INVALID: 'EIN_DOCUMENT_STATE_INVALID',
  CANCEL_NOT_SUPPORTED: 'EIN_CANCEL_NOT_SUPPORTED',
  QR_NOT_AVAILABLE: 'EIN_QR_NOT_AVAILABLE',
  VALIDATION_FAILED: 'EIN_VALIDATION_FAILED',
  ORIGINAL_NOT_FOUND: 'EIN_ORIGINAL_NOT_FOUND',
  ORIGINAL_NOT_ACCEPTED: 'EIN_ORIGINAL_NOT_ACCEPTED',
  ORIGINAL_NOT_QUEUED: 'EIN_ORIGINAL_NOT_QUEUED',
  ORIGINAL_FAILED: 'EIN_ORIGINAL_FAILED',
  CREDIT_EXCEEDS_ORIGINAL: 'EIN_CREDIT_EXCEEDS_ORIGINAL',
  NOT_A_CREDIT_NOTE: 'EIN_NOT_A_CREDIT_NOTE',
  MAX_ATTEMPTS: 'EIN_MAX_ATTEMPTS_REACHED',
  CREDENTIALS_MISSING: 'EIN_CREDENTIALS_MISSING',
  NETWORK: 'EIN_NETWORK_ERROR',
  AUTH_FAILED: 'EIN_AUTH_FAILED',
  REJECTED: 'EIN_REJECTED',
  INTERNAL: 'EIN_INTERNAL_ERROR',
  REASON_NOT_FOUND: 'EIN_REASON_NOT_FOUND',
  REASON_EXISTS: 'EIN_REASON_EXISTS',
  POLICY_INVALID: 'EIN_POLICY_INVALID',
  ARCHIVE_NOT_ELIGIBLE: 'EIN_ARCHIVE_NOT_ELIGIBLE',
  ARCHIVE_RANGE_INVALID: 'EIN_ARCHIVE_RANGE_INVALID',
} as const;
