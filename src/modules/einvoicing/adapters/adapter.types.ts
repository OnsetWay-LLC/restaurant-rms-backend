import type { HttpClient } from '../common/http-client';
import type {
  DocumentKind,
  Environment,
  SourceType,
} from '../einvoicing.constants';

/*
 * EIN adapter contract.
 *
 * The core (EinvoiceService) is country neutral: it maps a sale to a
 * NeutralInvoice, hands it to the adapter of the branch country and stores
 * what comes back. An adapter only knows ONE authority:
 *
 *   buildDocument  pure, synchronous: NeutralInvoice -> the payload the
 *                  authority expects (XML / JSON). It must NOT touch the
 *                  database or the network. It throws an
 *                  UnprocessableEntityException({ code: 'EIN_VALIDATION_FAILED',
 *                  errors: [...] }) when the sale cannot be reported.
 *   submit         sends the payload and ALWAYS returns a SubmitResult (it
 *                  does not throw for network problems / rejections).
 *   getStatus      optional: asks the authority for the final status of a
 *                  document that was answered with outcome 'pending'.
 *   cancel         optional: asks the authority to cancel a submitted document.
 *   testConnection optional: checks credentials / reachability.
 *
 * See NOTES.md for the step by step guide to write a new adapter.
 */

/* ----------------------------- settings ----------------------------- */

export interface FieldSpec {
  key: string;
  label: string;
  /* credentials are encrypted at rest and never returned in clear */
  location: 'credentials' | 'config';
  type: 'string' | 'secret' | 'number' | 'boolean' | 'select';
  required: boolean;
  options?: string[];
  default?: string | number | boolean;
  help?: string;
}

export interface AdapterSettings {
  environment: Environment;
  config: Record<string, unknown>;
}

export interface SettingsIssue {
  field: string;
  code: string;
  message: string;
}

export interface SettingsValidation {
  ok: boolean;
  errors: SettingsIssue[];
}

/* ------------------------- the neutral invoice ------------------------- */

export interface NeutralAddress {
  line1: string | null;
  city: string | null;
  /* ISO 3166-2 subdivision when known, e.g. JO-AM */
  region_code: string | null;
  postal_code: string | null;
  country_code: string;
  /* optional: only some authorities (Saudi standard invoices) ask for them */
  building_number?: string | null;
  district?: string | null;
}

export interface NeutralParty {
  legal_name: string | null;
  tax_number: string | null;
  /* national id / passport / other identification: scheme is adapter specific */
  identification: { scheme: string; value: string } | null;
  address: NeutralAddress | null;
  phone: string | null;
  email: string | null;
}

export type NeutralTaxCategory = 'standard' | 'zero_rated' | 'exempt';
export type NeutralPaymentMethod = 'cash' | 'card' | 'credit' | 'other';

export interface NeutralLine {
  line_no: number;
  name: string;
  /* decimal strings; all money is in the document currency, tax EXCLUSIVE */
  quantity: string;
  /* UN/ECE Recommendation 20 code, PCE = piece */
  unit_code: string;
  /* net price of ONE unit before the line discount */
  unit_price: string;
  /* the discount of the WHOLE line (net, not per unit) */
  discount_amount: string;
  tax_category: NeutralTaxCategory;
  /* percent, e.g. "16" */
  tax_rate: string;
  /* an extra (special) tax charged on the line, 0 when none */
  special_tax_amount: string;
  /* what the source system calculated (for cross checks), net and tax */
  source_net_amount: string;
  source_tax_amount: string;
  /* true for the synthetic line that carries the service charge */
  is_service_charge: boolean;
}

export interface NeutralReference {
  /* the original invoice a credit note refers to */
  local_number: string;
  uuid: string;
  issue_date: string | null;
  total_amount: string;
  /* the reason shown on the credit note */
  reason: string;
  /*
   * what the authority answered for the original (ein_documents.authority_reference),
   * null when it gave none. Egypt (ETA) references its own document ids, not ours.
   */
  authority_reference?: string | null;
}

export interface NeutralInvoice {
  document_kind: DocumentKind;
  source_type: SourceType;
  source_id: string;
  branch_id: string;
  branch_code: string;
  branch_name: string;
  /* the number the restaurant prints on the invoice */
  local_number: string;
  /* document UUID v4, generated once by the core and kept for every resend */
  uuid: string;
  /* gapless counter, only filled when the adapter has usesIcv = true */
  icv: number | null;
  /* hash of the previous document of the chain, only when the adapter has a hashChain */
  previous_hash?: string | null;
  /* yyyy-mm-dd of the sale (business date) */
  issue_date: string;
  issue_datetime: string;
  currency_code: string;
  payment_method: NeutralPaymentMethod;
  seller: NeutralParty;
  buyer: NeutralParty | null;
  lines: NeutralLine[];
  notes: string | null;
  reference: NeutralReference | null;
  /* totals of the source system, tax exclusive / tax / grand total */
  source_totals: { net: string; tax: string; total: string };
}

/* ------------------------------ results ------------------------------ */

export interface DocumentTotals {
  net: string;
  tax: string;
  total: string;
}

export interface BuiltDocument {
  format: 'xml' | 'json';
  /* the payload exactly as it is stored in ein_documents.request_payload */
  content: string;
  content_type: string;
  totals: DocumentTotals;
  /* hash chain adapters: the hash of this document (the next one's previous_hash) */
  document_hash?: string;
  /* ISO instant by which the authority must have the document (Saudi: 24 hours) */
  deadline_at?: string;
  /* a QR the adapter computed before submission, and whether it is the legal one */
  qr_payload?: string | null;
  qr_is_final?: boolean;
}

export interface AdapterMessage {
  code: string;
  message: string;
  category: string | null;
  severity: 'error' | 'warning' | 'info';
}

/*
 * accepted         the authority accepted the document (qr_payload filled)
 * rejected         the authority refused it: do not resend as is
 * pending          received, the final answer comes later (getStatus)
 * transient_error  nothing is decided (network, 5xx, bad credentials): retry
 */
export type SubmitOutcome =
  'accepted' | 'rejected' | 'pending' | 'transient_error';

export interface SubmitResult {
  outcome: SubmitOutcome;
  http_status: number | null;
  authority_reference: string | null;
  qr_payload: string | null;
  messages: AdapterMessage[];
  raw_response: unknown;
}

export interface DocumentIdentity {
  id: string;
  uuid: string;
  local_number: string;
  kind: DocumentKind;
  country_code: string;
  icv: number | null;
  attempt_no: number;
  authority_reference: string | null;
}

export interface SubmitContext {
  document: DocumentIdentity;
  built: BuiltDocument;
  credentials: Record<string, string>;
  settings: AdapterSettings;
  /* inject-able so tests can fake the network */
  http: HttpClient;
}

export type StatusContext = Omit<SubmitContext, 'built'> & {
  /* cancel(): the reason the operator gave (null / missing for the other calls) */
  reason?: string | null;
};

export interface CancelResult {
  cancelled: boolean;
  messages: AdapterMessage[];
  raw_response: unknown;
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
  details: Record<string, unknown>;
}

/*
 * Authorities that chain the documents (Saudi ICV + PIH). The core keeps one
 * row per chain in ein_hash_chain, locked during the building transaction: it
 * gives the adapter the previous hash (NeutralInvoice.previous_hash), takes the
 * next ICV from the chain, and stores BuiltDocument.document_hash afterwards.
 */
export interface HashChainSpec {
  /* previous_hash of the very first document */
  seed_hash: string;
  /* one chain per key (for example per authority environment) */
  key(settings: AdapterSettings): string;
}

export interface EinvoiceAdapter {
  /* ISO 3166-1 alpha-2, upper case */
  readonly countryCode: string;
  readonly displayName: string;
  /* false for the "planned" stubs */
  readonly implemented: boolean;
  /* true when the authority wants a gapless invoice counter (core allocates it) */
  readonly usesIcv: boolean;
  /* set when the documents form a hash chain; the core then owns the ICV (see HashChainSpec) */
  readonly hashChain?: HashChainSpec;
  /* true when a document that was built before must get a new uuid and ICV when it is rebuilt (resubmit) */
  readonly newIdentityOnResubmit?: boolean;

  /* credential fields (secret, stored encrypted) the owner must fill */
  requiredCredentialFields(): FieldSpec[];
  /* non secret settings (activity number, taxpayer type ...) */
  configFields(): FieldSpec[];
  /* external API root URLs per environment, shown to the frontend (optional) */
  endpoints?(): { production: string | null; sandbox: string | null };
  validateSettings(
    settings: AdapterSettings,
    credentials: Record<string, string>,
  ): SettingsValidation;

  /* credentials are given for authorities that sign the document (Saudi XAdES) */
  buildDocument(
    input: NeutralInvoice,
    settings: AdapterSettings,
    credentials?: Record<string, string>,
  ): BuiltDocument;
  submit(ctx: SubmitContext): Promise<SubmitResult>;

  getStatus?(ctx: StatusContext): Promise<SubmitResult>;
  cancel?(ctx: StatusContext): Promise<CancelResult>;
  testConnection?(ctx: StatusContext): Promise<ConnectionTestResult>;
}
