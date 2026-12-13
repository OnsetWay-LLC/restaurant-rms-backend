# EIN - E-invoicing (one neutral core + one adapter per country)

Status: Jordan (JoFotara), Saudi Arabia (ZATCA Fatoora phase 2) and Egypt (ETA e-invoice + e-receipt) implemented.
DE, ES, PT, IT, FR, TR, AE, CN are **interface_ready**: their settings (credentials, config) can be saved in advance, but they cannot be enabled
(`422 EIN_COUNTRY_NOT_IMPLEMENTED` naming the missing integration). See "INTERFACE-READY COUNTRIES" below.
Written without npm/network: type-checked with a strict tsc harness against stubs of Nest/class-validator,
the pure parts were run (21 specs) - see "Verified / not verified" at the end.

## How it works

```
sale committed ---> enqueueForSource()  (never throws)  ---> ein_documents(status=pending)
                                                                     |  job every 30 s (or POST run-queue / retry)
                                                                     v
   EinMapperService (reads the sale) -> NeutralInvoice -> adapter.buildDocument() -> request_payload (XML)
        (one transaction: row lock + ICV from ein_sequences, rolled back on any build error)
                                                                     v
                                          adapter.submit()  -> accepted | rejected | pending | transient_error
```

- The country is the **country of the branch** (`branches.country_code`). Per-country settings live in
  `ein_country_settings` and are edited through the API (never from code).
- **Fail-open**: issuing a sale never waits for, or fails because of, e-invoicing. POS hooks run after commit
  inside `enqueueForSource` (catches everything). The SAL hook runs inside the posting transaction but only
  inserts a row in a **savepoint** (no network). If a hook is lost (crash), the 10-minute **sweep** queues every
  sale of an enabled country made after `enabled_at` and older than 3 minutes that has no document.
- **Documents are never edited once accepted** (DB trigger). Correct an accepted invoice with a credit note.
- uuid / local number / ICV are fixed at the first build: every resend is the same document for the authority.
  `resubmit` rebuilds the payload from the sale but keeps uuid + ICV.
- Offline: network/5xx/429/401/403 are _transient_ - the document stays `pending` with exponential backoff
  (60 s, 120 s ... max 6 h) until `config.max_attempts` (default 8), then `failed` (manual retry resets the budget).
  Authority refusals (4xx with errors) -> `rejected` (no automatic retry).
- A credit note waits (`pending`, `last_error_code = EIN_ORIGINAL_NOT_ACCEPTED`, no attempt used) until the
  original invoice document is `accepted`; if the original never existed -> `failed EIN_ORIGINAL_NOT_FOUND`.

## Files

```
einvoicing.module.ts            module (EIN_ADAPTERS factory = the place to add a country)
einvoicing.constants.ts         statuses, source types, error codes (ERR), retry constants
einvoicing.controllers.ts       3 controllers, 14 endpoints
einvoicing-qr.controller.ts     GET /einvoicing/qr (QR of a sale) + POST documents/:id/actions/report-original
einvoice.service.ts             CORE: enqueueForSource, submitFor, retry, resubmit, cancel, process, poll, jobs, sweep
einvoice-sal.gateway.ts         SAL_EINVOICE_GATEWAY implementation (queues only)
jobs/ein-jobs.service.ts        30 s timer (EIN_JOBS_DISABLED=true stops it)
settings/ein-settings.service.ts  countries list, masked settings, update (encrypt), test-connection
documents/ein-documents.service.ts list/detail/attempts/qr/summary (branch scoped)
documents/ein-mapper.service.ts  POS invoice/refund + SAL invoice/credit note -> NeutralInvoice (read only)
documents/engine-lines.ts       pure: tax-engine line -> e-invoice line (+ service charge lines)
documents/refund-shares.ts      pure: refund by amount -> proportional shares, adjustment line, cumulative credit check (+ spec)
documents/ein-qr.ts             pure: QR placeholder text, placeholder/final resolution, flip detection (+ spec)
adapters/adapter.types.ts       THE CONTRACT: EinvoiceAdapter, NeutralInvoice, FieldSpec, SubmitResult ...
adapters/adapter-registry.service.ts  register(), get(), list(), getForBranch(branchId)
adapters/country-profiles.ts   per-country metadata + field specs of the interface_ready countries (source: einv_research)
adapters/planned-adapter.ts     the interface_ready stub (built from a CountryProfile)
adapters/intermediary-adapter-base.ts  abstract base of the future accredited-provider adapters (+ interface-ready.spec.ts)
adapters/egypt/*                Egypt, see the EGYPT section (eg-serialize, eg-calc, eg-config, eg-cms, eg-signer, eg-document, eg-response, eg-mock, eta.adapter, egypt.spec)
adapters/jordan/jo-calc.ts      pure: appendix formulas (ROUND 9), formatAmount
adapters/jordan/jo-xml.ts       pure: tiny XML writer + UBL 2.1 tree
adapters/jordan/jo-document.ts  config, code lists, validation, NeutralInvoice -> XML
adapters/jordan/jofotara.adapter.ts  adapter: request/response, mock client, test connection
adapters/jordan/jordan.spec.ts  jest spec (calc, XML, validation, response, mapping, backoff)
common/http-client.ts           HttpClient interface + FetchHttpClient (global fetch + timeout), token EIN_HTTP_CLIENT
common/ein-crypto.ts            AES-256-GCM, key EIN_SECRET_KEY (16+ chars), masking
common/ein-retry.ts             backoffSeconds, maxAttemptsOf
common/ein-types.ts             row types, errorInfo, DeferredError
dto/einvoicing.dto.ts           DTOs
src/database/migrations/20261103100000_create_einvoicing.ts
src/database/migrations/20261103120000_einvoicing_qr_final.ts   qr_is_final, source_type sal_invoice_void, index on ref_document_id
src/database/seeds/065_einvoicing_permissions.ts
```

Tables: `ein_country_settings`, `ein_documents`, `ein_attempts`, `ein_sequences` (gapless counters, row locked),
`ein_audit` (append only).

## Endpoints (prefix `/api/v1/einvoicing`, all `scope: 'any'`, documents are filtered by branch scope)

| #   | Method    | Path                                              | Permission                                                                                                                                | Body / query                                                                                                                                                                                      |
| --- | --------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | GET       | `/countries`                                      | ein.settings.view                                                                                                                         | - registry: `implemented`, `status` (`implemented` / `interface_ready`), `integration_model`, `required_from_restaurant`, `legal_dates`, `docs_urls`, `notes`, enabled, field specs               |
| 2   | GET       | `/settings/:country_code`                         | ein.settings.view                                                                                                                         | credentials returned masked (`set`, `masked`)                                                                                                                                                     |
| 3   | PUT       | `/settings/:country_code`                         | ein.settings.configure                                                                                                                    | `enabled?`, `environment?` (sandbox/production), `credentials?` {key: value, "" removes}, `config?` (merge, null removes)                                                                         |
| 4   | POST      | `/settings/:country_code/actions/test-connection` | ein.settings.configure                                                                                                                    | -                                                                                                                                                                                                 |
| 5   | GET       | `/documents`                                      | ein.document.view                                                                                                                         | `status, country_code, branch_id, source_type, source_id, document_kind, local_number, from, to, limit<=200, offset`                                                                              |
| 6   | GET       | `/documents/:id`                                  | ein.document.view                                                                                                                         | detail incl. `request_payload`, `response_payload`, `attempts`                                                                                                                                    |
| 7   | GET       | `/documents/:id/attempts`                         | ein.document.view                                                                                                                         | -                                                                                                                                                                                                 |
| 8   | GET       | `/documents/:id/qr`                               | ein.document.view                                                                                                                         | `qr_payload` = the text to turn into a QR on the invoice (only when accepted)                                                                                                                     |
| 9   | POST      | `/documents/:id/actions/retry`                    | ein.document.retry                                                                                                                        | send the stored payload again (pending/failed/draft; polls when `submitted`)                                                                                                                      |
| 10  | POST      | `/documents/:id/actions/resubmit`                 | ein.document.retry                                                                                                                        | rebuild from the sale + send (failed/rejected/pending/draft)                                                                                                                                      |
| 11  | POST      | `/documents/:id/actions/cancel`                   | ein.document.cancel                                                                                                                       | `reason` (3-500). Not for accepted.                                                                                                                                                               |
| 12  | POST      | `/documents/actions/submit-for`                   | ein.document.submit                                                                                                                       | `source_type` (pos_invoice/pos_refund/sal_invoice/sal_credit_note), `source_id` -> creates + sends                                                                                                |
| 13  | POST      | `/documents/actions/run-queue`                    | ein.document.retry                                                                                                                        | runs one job tick now: `{processed, polled, swept}`                                                                                                                                               |
| 14  | GET       | `/reports/summary`                                | ein.report.view                                                                                                                           | `branch_id, from, to` -> counts by country/status, by source, oldest pending, needs_attention                                                                                                     |
| 15  | GET       | `/qr`                                             | `ein.document.view` OR `pos.invoice.view` (pos__) / `sal.invoice.view`, `sal.credit_note.view` (sal__), checked on the branch of the sale | `source_type`, `source_id` -> `qrFor()`: `{enabled, is_placeholder, qr_payload, status, document_id, authority_reference, country_code}`                                                          |
| 16  | POST      | `/documents/:id/actions/report-original`          | ein.document.submit                                                                                                                       | credit note failed with `EIN_ORIGINAL_NOT_FOUND`: queues the ORIGINAL invoice (late report) and puts the credit note back in the queue                                                            |
| 17  | GET (SSE) | `/qr/stream`                                      | same as #15                                                                                                                               | same query; sends the state, then an `einvoice_qr` event on every change, ends when the real QR arrived / country off / after 10 min (token in the Authorization header, like `pos/stream/floor`) |

Role grants (065): OWNER/GENERAL_MANAGER/CFO all; BRANCH_MANAGER document.view/submit/retry + report.view;
ACCOUNTANT/HQ_ACCOUNTANT/AUDITOR settings.view + document.view + report.view.

## Error codes

`EIN_COUNTRY_UNKNOWN` (404/400), `EIN_COUNTRY_NOT_IMPLEMENTED` (422), `EIN_NOT_ENABLED` (422), `EIN_SETTINGS_INVALID` (422, `errors[]`),
`EIN_SECRET_KEY_MISSING` (422), `EIN_DOCUMENT_NOT_FOUND` (404), `EIN_SOURCE_NOT_FOUND` (404), `EIN_SOURCE_NOT_READY` (422),
`EIN_DOCUMENT_EXISTS` (409, `document_id`), `EIN_DOCUMENT_ACCEPTED_IMMUTABLE` (409), `EIN_DOCUMENT_STATE_INVALID` (409),
`EIN_CANCEL_NOT_SUPPORTED` (422), `EIN_QR_NOT_AVAILABLE` (404), `EIN_NOT_A_CREDIT_NOTE` (409).
Stored on the document (`last_error_code`): `EIN_VALIDATION_FAILED` (details in `response_payload.validation`), `EIN_ORIGINAL_NOT_FOUND`,
`EIN_ORIGINAL_NOT_ACCEPTED`, `EIN_ORIGINAL_NOT_QUEUED`, `EIN_ORIGINAL_FAILED`, `EIN_CREDIT_EXCEEDS_ORIGINAL`, `EIN_MAX_ATTEMPTS_REACHED`, `EIN_NETWORK_ERROR`, `EIN_AUTH_FAILED`, `EIN_AUTHORITY_UNAVAILABLE`, `EIN_REJECTED`,
`EIN_QR_MISSING` (warning), `EIN_CANCELLED`, `EIN_INTERNAL_ERROR`, plus the authority's own codes (Jordan: `EINV_CODE`).
Jordan validation codes (inside `EIN_VALIDATION_FAILED`): `JO_SELLER_TAX_NUMBER`, `JO_SELLER_NAME`, `JO_ACTIVITY_NUMBER`, `JO_SCOPE_INVALID`,
`JO_CURRENCY`, `JO_DATE`, `JO_ID`, `JO_ICV`, `JO_NO_LINES`, `JO_LINE_NAME/QTY/PRICE/DISCOUNT`, `JO_TAX_PERCENT`, `JO_TAX_NOT_ALLOWED`,
`JO_SPECIAL_TAX`, `JO_BUYER_NAME`, `JO_BUYER_SCHEME`, `JO_BUYER_ID`, `JO_CREDIT_REFERENCE`, `JO_CREDIT_REASON`.

## Environment

- `EIN_SECRET_KEY` (16+ chars) - required to store credentials (own key, not MKT_SECRET_KEY).
- `EIN_JOBS_DISABLED=true` - do not start the timer.

## Jobs

`EinJobsService`, one timer, 30 s: `processDue` (pending, `next_attempt_at <= now`, batch 20) + `pollDue` (status `submitted`, adapters with
`getStatus`) + every 10 min `sweepMissing`. Claims (`claimed_until`, 5 min) prevent a double send between the timer and a manual call.

## Wiring done (edits outside the module)

1. `src/app.module.ts` - `EinvoicingModule` import.
2. `src/modules/pos/pos.module.ts` - imports `EinvoicingModule`.
3. `src/modules/pos/orders/payments.service.ts` - after the payment that issues the invoice commits:
   `await this.einvoice.enqueueForSource('pos_invoice', issuedInvoiceId)` (injected `EinvoiceService`).
4. `src/modules/pos/orders/refunds.service.ts` - after the refund commits: `enqueueForSource('pos_refund', refundId)`.
5. `src/modules/sales/sales.module.ts` - imports `EinvoicingModule`; `SAL_EINVOICE_GATEWAY` is now `useExisting: EinvoiceSalGateway`
   (was `NoopEInvoiceGateway`). SAL already called the gateway when posting an invoice / credit note, so no SAL service code changed.
   `sal_invoices/sal_credit_notes.e_invoice_status` shows `queued -> accepted/rejected/failed/cancelled`, `e_invoice_id` = authority reference.

6. `src/modules/pos/orders/invoices.service.ts` (`get`, `getForOrder`), `pos-extras.service.ts` (`reprint`) and `refunds.service.ts` (`get`, therefore also
   the `create` response): every response now carries `einvoice: { enabled, status, is_placeholder, qr_payload, authority_reference }` (EinvoiceService.viewFor).
7. `src/modules/sales/invoices/invoices.service.ts` (`view`, type `InvoiceView`) and `credit-notes/credit-notes.service.ts` (`view`, `CreditNoteView`): same `einvoice` field.
8. `SalInvoicesService.voidInvoice`: after the void commits, `EinvoiceService.onSalInvoiceVoided(id, userId)` (never throws).
9. `einvoicing.module.ts` also provides `OrderEventsService` (stateless) for the `einvoice_qr_final` line in the POS order trail.

## Credit notes / refunds

Every refund is queued by `RefundsService.create` right after it commits (the only place that inserts `pos_refunds`; a duplicate
`client_generated_id` re-queues harmlessly: `reason: exists`). SAL credit notes are queued by the SAL gateway when they are posted. The sweep covers lost hooks.
Each credit note is its own document (own uuid, own ICV) and references the ORIGINAL invoice number + UUID + total (`BillingReference`).

| Case                                                                           | What is sent                                                                                                                                                                                                                                                                         | Notes                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| partial refund by lines                                                        | `pos_refund_lines`: refunded quantity, net, tax, service charge share                                                                                                                                                                                                                | tax split comes from the invoice snapshot                                                                                                                                                                                                                                 |
| partial refund by AMOUNT only                                                  | POS spreads the amount over ALL invoice lines in proportion (tax + service charge follow) and stores those lines; the rounding goes on the last line. EIN sends them as normal lines                                                                                                 | if a refund has no stored lines (old data): `proportionalShares()` does the same from the snapshot; if the snapshot has no tax figures: ONE line "Refund adjustment" (net = amount - tax, rate = tax/net snapped to the whole %)                                          |
| several partial refunds                                                        | one credit note each, all pointing at the same original                                                                                                                                                                                                                              | cumulative guard before building: sum of the other non-cancelled credit notes + this one <= original total + 0.05, otherwise `failed EIN_CREDIT_EXCEEDS_ORIGINAL` (POS and SAL already refuse more than the invoice; this protects against rounding drift and data fixes) |
| full refund                                                                    | all lines, quantity and amounts of the invoice                                                                                                                                                                                                                                       | the POS invoice becomes `refunded`                                                                                                                                                                                                                                        |
| refund with service charge                                                     | service charge lines per tax category (as on the invoice)                                                                                                                                                                                                                            |                                                                                                                                                                                                                                                                           |
| refund with tip                                                                | tips are not invoiced and a POS refund cannot exceed the invoice grand total, so a tip is never in a credit note                                                                                                                                                                     | tip refunds stay a cash/accounting matter                                                                                                                                                                                                                                 |
| refund paid by credit / wallet / points / gift card / on account / cash / card | identical credit note (the sale value is credited, whatever tender gives the money back)                                                                                                                                                                                             | `payment_method` on the document is taken from the original sale                                                                                                                                                                                                          |
| original pending / submitted                                                   | credit note waits: `pending`, `EIN_ORIGINAL_NOT_ACCEPTED`, re-checked every 5 min, no attempt used                                                                                                                                                                                   | woken immediately when the original is accepted                                                                                                                                                                                                                           |
| original failed / rejected                                                     | waits: `pending`, `EIN_ORIGINAL_FAILED`, re-checked hourly                                                                                                                                                                                                                           | resolve: fix + `resubmit` the invoice (credit note wakes when accepted), OR `cancel` the invoice: its not-accepted credit notes are cancelled with it (pair cancel; audit `cancel`)                                                                                       |
| original sale newer than 2 h but no document yet                               | waits: `EIN_ORIGINAL_NOT_QUEUED` (the hook / sweep is about to create it)                                                                                                                                                                                                            |                                                                                                                                                                                                                                                                           |
| original issued before the country was enabled (no document)                   | `failed`, `EIN_ORIGINAL_NOT_FOUND`, never retried                                                                                                                                                                                                                                    | manual path: `POST documents/:id/actions/report-original` (queues the original late, the credit note follows once it is accepted), or `actions/cancel` with a reason (the refund stays a POS fact only)                                                                   |
| original document cancelled                                                    | `failed EIN_ORIGINAL_NOT_FOUND`                                                                                                                                                                                                                                                      | cancel the credit note too                                                                                                                                                                                                                                                |
| SAL credit note                                                                | same rules; lines from `sal_credit_note_lines`                                                                                                                                                                                                                                       | SAL credit notes are always line based                                                                                                                                                                                                                                    |
| SAL invoice voided after issue                                                 | `SalInvoicesService.voidInvoice` -> `onSalInvoiceVoided`: invoice document not accepted yet -> it is cancelled (authority never saw it); accepted or being processed -> a full credit note, source type `sal_invoice_void`, number `<invoice no>-V`, all lines, reason = void reason | SAL refuses to void an invoice with payments / credit notes, so there is no partial overlap                                                                                                                                                                               |

Decision on payment void / invoice cancel in POS: `reversePayment` is only allowed while the order is still editable (no invoice exists yet), and POS has no
"cancel invoice after issue" - every post-issue correction is a refund. So nothing is sent to the authority for a payment reversal; the only reversal of an issued
invoice is the refund (credit note). The one real "cancel after issue" in the system is the SAL invoice void above. Authorities that cannot cancel (JoFotara) get a credit note;
for an authority with a cancel call the adapter's `cancel()` is used only for documents it has not accepted.

## QR placeholder

`EinvoiceService.qrFor(sourceType, sourceId)` (never throws, answers `enabled:false` on any problem):

- country has no e-invoicing (not implemented / not enabled / sale older than `enabled_at`) and no document: `{enabled:false, is_placeholder:false, qr_payload:'', status:null}`.
- otherwise `enabled:true`. A sale with no document yet is already `status:'pending'` with a placeholder, so the cashier can print immediately.
- **placeholder**: `PENDING-EINV|<country>|<local number>|<document uuid, else sale id>` (constants `QR_PLACEHOLDER_PREFIX/SEPARATOR`, builder `placeholderQr()` in `documents/ein-qr.ts`;
  `|` and spaces inside a field become `_`). Deterministic and obviously not a legal QR. `is_placeholder:true` for every status except accepted and except an adapter-final QR.
- **final**: `ein_documents.qr_payload` + `qr_is_final=true`. Set (a) on acceptance (authority QR; if the answer has none, the QR the adapter computed before submission is kept),
  (b) when the adapter marks a QR it computed locally as final BEFORE submission (Saudi simplified invoices): `buildDocument()` result may carry optional `qr_payload` and `qr_is_final`
  (the core reads them from the returned object; a `pending` submit result may also carry `qr_is_final`). Rows accepted before the column existed count as final.
- accepted by an authority that returns no QR at all: `qr_payload:''`, `is_placeholder:false` (print nothing - never a fake code on a legally accepted invoice).
- the flip placeholder -> final writes the audit line `einvoice_qr_final` (ein_audit) and, for a POS invoice / refund, the same event type in the order trail
  (`pos_order_events`, hash chained, actor = cashier who issued it). The cashier screen refreshes from `GET /einvoicing/qr/stream` (SSE), the order-trail event, or by polling `GET /einvoicing/qr`.

Where it is exposed: POS `GET pos/orders/:id/invoice`, `GET pos/invoices/:id`, invoice reprint response, `GET pos/refunds/:id` and the refund create response; SAL `GET sales/invoices/:id` and
`GET sales/credit-notes/:id` (field `einvoice`); `GET /api/v1/einvoicing/qr?source_type=&source_id=` for any of the five source types.

## What to wire on the receipt printer

1. Print `einvoice.qr_payload` as a QR code whenever `einvoice.enabled` is true; print nothing when it is false.
2. While `einvoice.is_placeholder` is true add a visible line next to it ("E-INVOICE PENDING - not a valid tax QR"); the QR text itself starts with `PENDING-EINV|`.
3. After the sale, poll `GET /einvoicing/qr` (every 5-10 s for ~2 min) or watch the order trail for `einvoice_qr_final`; when `is_placeholder` becomes false, offer / do a reprint
   (`POST pos/invoices/:id/reprints` returns the invoice with the real QR; the "COPY n" stamp stays).
4. A refund slip uses the `einvoice` field of the refund response in the same way.
5. If `status` is `rejected` / `failed` keep printing the placeholder and tell the manager (Documents list, `needs_attention`).

## JORDAN (JoFotara) - what is implemented

Settings (`PUT /settings/JO`): credentials `client_id`, `secret_key`; config `taxpayer_type` (income | general_sales | special_sales),
`invoice_scope` (local | export | development), `activity_number` (SellerSupplierParty id), optional `seller_tax_number`, `seller_name`
(otherwise the restaurant profile `tax_number` / `legal_name`), `base_url`, `timeout_ms`, `buyer_required_threshold` (10000),
`max_attempts`, `service_charge_label`, test switches `mock` / `mock_reject`.

- UBL 2.1 `Invoice` exactly like the official samples: invoice (388) and credit note (381) for income / general sales / special sales;
  type code `name` = scope(0/1/2) + payment(1 cash/2 receivable) + taxpayer(1/2/3).
- Appendix formulas with ROUND 9 (`jo-calc.ts`): line extension, line tax, RoundingAmount, TaxExclusive, TaxInclusive, allowance, special tax base.
- Categories: standard `S` (1,2,3,4,5,7,8,10,16 %), exempt `Z`, zero-rated `O` (as the guide defines them). Credit notes add per-category
  `TaxSubtotal`s, `BillingReference` (original number, UUID, total), `PaymentMeans 10` + reason, `PrepaidAmount 0`.
- ICV = gapless counter `ein_sequences('JO','icv')`, allocated in the building transaction.
- Submission: `POST {base_url}` headers `Client-Id`, `Secret-Key`, body `{"invoice": base64(XML)}`; response `EINV_RESULTS`
  (`status`, `ERRORS[]`), `EINV_QR`, `EINV_NUM` -> `accepted`/`rejected`; 401/403/408/425/429/5xx and network errors are transient.
- Restaurant specifics (engine-lines.ts): the service charge becomes a synthetic line per tax category (its tax is split from the item tax),
  prices include-tax sales are converted to net unit prices, discounts are converted to net, invoice exemptions become category `Z`,
  payment `on_account` -> receivable, tips are not invoiced.
- Test mode `config.mock=true` (+ `mock_reject=true`): the adapter plays JoFotara with a canned answer, nothing is sent (see EIN_TESTPLAN.md).

## Adapter-authoring guide (next countries) - step by step

1. Read `adapters/adapter.types.ts` (the contract) and `adapters/jordan/*` (a complete example).
2. Create `adapters/<country>/<name>.adapter.ts`: `@Injectable() class XAdapter implements EinvoiceAdapter` with `countryCode` (ISO-2 upper),
   `displayName`, `implemented = true`, `usesIcv` (true only if the authority wants a gapless counter; the core then gives you `input.icv`).
3. `requiredCredentialFields()` / `configFields()`: `FieldSpec[]`. `type: 'secret'` + `location: 'credentials'` fields are encrypted and masked;
   everything else goes to `config`. The settings API validates keys against these lists.
4. `validateSettings(settings, credentials)`: return `{ok, errors[]}`. The core calls it before enabling and before every send; a failure
   keeps documents `pending` (they wait for the owner to fix the settings).
5. `buildDocument(input: NeutralInvoice, settings)`: **pure and synchronous** (no DB, no network). Map the NeutralInvoice (seller, buyer, lines are
   tax-exclusive, service charge already a normal line, `reference` set for credit notes, `uuid` and `icv` already allocated) to the payload.
   Throw `UnprocessableEntityException({code:'EIN_VALIDATION_FAILED', message, errors:[{field,code,message}]})` for business problems:
   the document becomes `failed` and the operator uses `resubmit` after fixing the data. Return `{format, content, content_type, totals}`.
   Keep calculations in pure functions and write a spec like `jordan.spec.ts`.
6. `submit(ctx)`: use `ctx.http` (never `fetch` directly - tests inject a fake), `ctx.credentials`, `ctx.settings`. **Never throw for network or
   authority problems**: return `{outcome, http_status, authority_reference, qr_payload, messages, raw_response}` where outcome is
   `accepted | rejected | pending | transient_error`. Return `pending` for asynchronous authorities and implement `getStatus(ctx)`.
   Put the data the printed invoice needs (QR text, hash, ATCUD ...) in `qr_payload` (text) and `authority_reference`.
7. Optional: `cancel(ctx)` (authorities with a cancellation call), `testConnection(ctx)`.
8. Register it in `einvoicing.module.ts`: add the class to `providers`, and to the array returned by the `EIN_ADAPTERS` factory (inject it).
   Also remove the country from `COUNTRY_PROFILES` (adapters/country-profiles.ts) so its interface_ready stub is no longer created
   (`registry.register` would let the real adapter replace a stub anyway; two real ones throw). Keep the country's metadata by moving it
   to `IMPLEMENTED_METADATA` in the same file.
9. If the country needs data the sale tables do not hold (buyer id, address, hash chain ...), extend `NeutralInvoice` (optional fields),
   fill them in `ein-mapper.service.ts`, and document it here. Do not read sale tables from the adapter.
10. Test with the mock pattern: a `config.mock` switch or a fake `HttpClient` in a spec. Add the live steps to EIN_TESTPLAN.md.
11. If the country needs a different document per branch type, branch on `input.branch_code` / `input.source_type` inside `buildDocument`.

## Gaps and assumptions (be honest)

- **Not compiled with the real project** (no npm). Strict tsc against stubs passes; eslint was not run. Jest was not run: the spec was executed with a
  small harness + a BigInt stand-in for decimal.js (21/21). Run `npm run build && npm run lint && npx jest einvoicing` first.
- JoFotara **response layout** (`EINV_RESULTS`, `EINV_QR`, `EINV_NUM`) is not in the guide v1.4 (it only says "a JSON with messages and a QR");
  it is the layout the production service is known to use. The parser is tolerant but must be confirmed against the sandbox.
- **Sandbox URL is not in the guide** (only `https://backend.jofotara.gov.jo/core/invoices/`); the default sandbox URL
  (`https://sandbox.jofotara.gov.jo/core/invoices/`) is a guess - set `config.base_url` if different.
- `currencyID` is `JO` for JOD (as in every official sample), the ISO code for other currencies (guide does not say).
- The e-invoice is built from the tax-engine figures (net, rate); JoFotara recomputes tax = net x rate with 9 digits, so the e-invoice total can differ
  from the printed POS total by the engine's single 2-decimal rounding (<= 0.005). Authority tolerance is unknown.
- Seller address is only the country (the guide asks for nothing else). Buyer: POS uses the CRM customer name/phone only (CRM has no national/tax id), so a
  receivable (`on_account`) POS sale without a named customer, or a cash sale above 10,000, fails validation (`JO_BUYER_NAME`). SAL buyers send `TN` = tax registration no.
- A retry after an **ambiguous timeout** (request reached JoFotara, answer lost) will probably be rejected as a duplicate; the operator reconciles by hand.
  There is no status query in the guide.
- JoFotara has no cancel call: an accepted invoice is corrected by a credit note (the API refuses to cancel accepted documents). `cancel` only cancels documents
  the authority never accepted (the sale itself is not touched).
- Special-tax lines are supported by the builder (`special_tax_amount`) but no sale source fills it yet.
- Export / development-area invoices are produced from `invoice_scope`, but export-specific fields are not in the guide.
- Refunds of invoices that were issued before the country was enabled fail with `EIN_ORIGINAL_NOT_FOUND` (nothing to credit at the authority); see the matrix for the manual path.
- QR push: own SSE endpoint (`/qr/stream`, polls the document every 2 s inside the stream, like `pos/stream/floor`) + the order-trail event. A push through the notification bus
  (`NotificationsStreamBus`) would need a new `StreamSignal` kind in the NTF module (not done: outside this module).
- `BuiltDocument.qr_payload` / `qr_is_final` exist now and the Saudi adapter fills them (simplified invoices: final QR before submission).
- The cumulative credit guard compares with the e-invoice totals stored on the documents (authority rounding), tolerance `CREDIT_TOLERANCE` = 0.05.
- `sal_invoice_void` is a source type of its own: `POST documents/actions/submit-for` accepts it (the invoice must be `reversed`).
- Per-line unit code is always `PCE`. Item names are the sale line names (modifiers appended, max 200 chars), no translation.
- Multi-instance deployment: the claim column protects against double sends, but run the timer on one instance (`EIN_JOBS_DISABLED=true` on the others).

## SAUDI ARABIA (ZATCA Fatoora phase 2) - what is implemented

Code: `adapters/saudi/` (pure builders `sa-*.ts`, `zatca.adapter.ts`, `sa-onboarding.service.ts`, `sa-actions.controller.ts`), migration
`src/database/migrations/20261103110000_einvoicing_sa.ts` (`ein_documents.document_hash`, `deadline_at`, table `ein_hash_chain`, delete-blocking trigger).
Specs: `adapters/saudi/saudi.spec.ts` (47 specs on the pure parts, mock gateway included).

**Documents**: UBL 2.1 `Invoice` root for 388 invoice / 381 credit note / 383 debit note, `ProfileID reporting:1.0`, `InvoiceTypeCode name` = `0100000` standard / `0200000` simplified.
Standard (clearance) iff the buyer has a valid 15-digit VAT number (`3...3`) and `config.invoice_mode` is `auto`; otherwise simplified (reporting, within 24 h). ICV and PIH are
`AdditionalDocumentReference`s, QR is the third (excluded from the hash). C14N 1.1 + SHA-256, ECDSA signature, XAdES-B-B enveloped block, QR TLV tags 1-9 (1-8 for standard).
Amounts: line net 2 dp, line VAT = round2(net x rate), category VAT = round2(sum of nets x rate), price <= 4 dp, quantity 6 dp, half-up.
Issue date/time are written in Saudi time (UTC+3); `use_utc_timestamps=true` switches to UTC with `Z`.

**Hash chain**: `ein_hash_chain(country_code, chain_key)` holds `last_icv`, `last_hash`. `EinvoiceService.build()` locks the row (`FOR UPDATE`) in the build transaction, so ICV is gapless
and PIH is the previous document hash (seed = base64(hex(sha256("0")))). The chain key is the stage (`developer-portal` / `simulation` / `core`, or `mock`) so test and production chains never mix.
A rejected document keeps its place in the chain (ZATCA saw it); `resubmit` of a rejected/failed document issues a new uuid, ICV, hash and QR (`newIdentityOnResubmit`).

**Offline**: a transient error (network, 401, 429, 5xx) keeps the document pending with a retry delay capped at 30 min until `deadline_at` (issue time + 24 h) has passed; only then it becomes failed.
`GET documents/summary` shows `past_deadline` and `near_deadline` (less than 4 h left) for pending/failed simplified invoices.

**Core changes made for SA** (generic, Jordan unaffected): `EinvoiceAdapter.hashChain?`, `newIdentityOnResubmit?`, `buildDocument(input, settings, credentials?)`; `BuiltDocument.document_hash/deadline_at/qr_payload/qr_is_final?`;
`NeutralInvoice.previous_hash?`; `NeutralAddress.building_number/district?`; `EinSettingsService.patchValues()` (merge + encrypt + audit of key names).

### New endpoints (permission `ein.settings.configure`, scope any, all `POST`, answer 200)

| Path under `/api/v1/einvoicing/settings/SA/actions` | Body             | Does                                                                                                    |
| --------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------- |
| `/generate-csr`                                     | `{force?}`       | creates the device key (kept encrypted) and the CSR; refuses to replace an existing key without `force` |
| `/compliance-csid`                                  | `{otp}` 6 digits | sends the CSR + OTP, stores the compliance CSID                                                         |
| `/run-compliance-checks`                            | -                | sends 6 signed samples (3 for a simplified-only unit), all must pass                                    |
| `/production-csid`                                  | -                | exchanges the compliance request id for the production CSID, stores it                                  |

Config keys (plain): `seller_name, seller_vat_number, seller_crn, seller_street, seller_building_number, seller_district, seller_city, seller_postal_code, branch_name, industry, invoice_type_mask (1100/1000/0100), invoice_mode (auto|simplified_only), key_curve, zatca_stage, base_url, csr_template_name, egs_solution_name, egs_model, egs_uuid, accept_language, utc_offset_minutes, use_utc_timestamps, zero_rated_reason_code, exempt_reason_code, timeout_ms, mock, mock_result`. Credentials (one encrypted blob): `private_key, csid_certificate, csid_secret, csid_request_id,
production_certificate, production_secret, production_request_id`.

### What the restaurant owner must do (once per branch unit)

1. Be registered for VAT and log in to the Fatoora portal (fatoora.zatca.gov.sa) with the ZATCA account.
2. Fill the SA settings (seller name, 15-digit VAT number, CRN, full address) via `PUT settings/SA`.
3. In the portal: "Onboard new solution unit / device", choose the invoice types, copy the **6-digit OTP** (valid about 1 hour).
4. Call `generate-csr`, then `compliance-csid` with the OTP, then `run-compliance-checks`, then `production-csid`. Each call answers what was stored; none returns the secrets.
5. `PUT settings/SA` with `enabled=true`. New sales are then signed, chained and reported.
   Use `zatca_stage=developer-portal` or `simulation` first (the portal gives a separate OTP per stage); `core` is production.

### Mock mode

`config.mock=true` (`mock_result` = accepted | warning | rejected): the whole flow, onboarding included, runs against an in-memory gateway which really checks hash, signature and QR of every document and
issues certificates from a mock CA. No network. Mock documents use their own chain key.

### secp256k1 vs P-256 [CONFLICT]

The sources disagree. The Technical Guideline OpenSSL command and the SDK/community implementations (zatca-xml-js) use **secp256k1**; the security-features PDF and one vendor document mention P-256 / prime256v1.
Decision: default `key_curve=secp256k1` (what the official sample commands generate), switchable to `prime256v1` in config before `generate-csr`. If the sandbox rejects the CSR with an algorithm error, flip it and repeat.
Not settled from a primary source, to be confirmed on the first real sandbox call.

### Verified / not verified

Verified here (no network): C14N 1.1 output equals libxml2's on a test vector; the CSR has the same DER structure as OpenSSL's and passes `openssl req -verify`; the invoice signature verifies with OpenSSL;
hash exclusions, QR tags, rounding rule, chain linkage, status interpretation, headers/URLs (jest harness 47/47, strict tsc clean). eslint and the real `npm run build` were NOT run.
NOT verified (no access to ZATCA): the official sample XMLs and Swagger could not be fetched; the SignedProperties digest convention, base64(hex) digests and sign-over-hash-bytes follow reference implementations;
the sandbox CSR template name (`TSTZATCA-Code-Signing`) is a guess (override with `template_name`); IssueTime format; response JSON layout; 409 semantics; schematron rules beyond the ones coded.

### SA gaps

- One EGS unit per country (one certificate for all branches); per-branch units would need per-branch settings.
- Buyer building number / district come from the SAL billing address JSON (`building_number`, `district`); POS walk-in sales are simplified so need no buyer.
- No certificate renewal (PATCH production csid); production CSIDs expire (about 5 years) and must be re-onboarded.
- Credit/debit notes use the `Invoice` root with codes 381/383 (as in the SDK samples); debit notes are only produced in compliance checks.
- Per-line rounding can differ from the POS totals by a few halalas; the ZATCA totals are the ones sent.
- VATEX exemption/zero-rate reason codes must be set in config (`zero_rated_reason_code`, `exempt_reason_code`), otherwise such lines fail validation.
- For an immediate printed QR the POS should call `process()` right after enqueue; otherwise the placeholder QR is shown until the 30 s job runs.

## Core changes made for EG (generic, Jordan and Saudi unaffected)

- `NeutralReference.authority_reference?`: what the authority answered for the ORIGINAL document (filled by `ein-mapper.service.ts`). ETA credit/debit
  notes and return receipts reference the ETA id, not our uuid.
- `StatusContext` = `Omit<SubmitContext,'built'> & { reason? }`; `einvoice.service.ts` passes the operator reason to `adapter.cancel()` (ETA needs it).
- `AdapterListItem.status` is now `'implemented' | 'interface_ready'` (was `'planned'`), plus the metadata fields. `PLANNED_COUNTRIES` was replaced by `COUNTRY_PROFILES`.

## EGYPT (ETA e-invoice v1.0 + e-receipt v1.2) - what is implemented

Adapter `adapters/egypt/eta.adapter.ts` (`EtaAdapter`, country `EG`, `usesIcv`, `hashChain`, `newIdentityOnResubmit`). Specs: `egypt.spec.ts` (47 cases).

**Two document families, chosen by `config.document_mode`** (`auto` default, `invoice`, `receipt`):

- `auto`: a sale with a buyer that has a tax registration number, or any SAL sale, becomes an e-invoice; a POS walk-in sale becomes an e-receipt. A credit
  note follows the kind of the document it credits (decided from the stored `authority_reference`: 26 chars = invoice, 64 hex = receipt).
- **E-invoice** (B2B): JSON document v1.0, `documentType` I / C / D, issuer, receiver (B business / P person / F foreign), `taxpayerActivityCode`,
  `internalID` (our local number), `dateTimeIssued` (UTC), `invoiceLines` (`unitValue.amountEGP`, `discount`, `taxableItems`), totals, `references[]` for C/D = the
  ETA uuid of the original. Submitted with `POST {api}/api/v1.0/documentsubmissions {documents:[...]}`. Answer 202 -> `pending` (the ETA uuid is stored in
  `authority_reference`), `rejectedDocuments` -> `rejected` with the error details, then `GET /api/v1.0/documents/{uuid}/details` (job polling): `Valid` -> `accepted`
  with `qr_payload` = `{portal}/documents/{uuid}/share/{longId}`, `Invalid`/`Rejected`/`Cancelled` -> `rejected`, otherwise `pending`.
  Cancel: `PUT /api/v1.0/documents/state/{uuid}/state {status:'cancelled', reason}` (only for e-invoices, and the core calls it only while the document is `submitted`;
  an `accepted` document is refused by the core with `EIN_DOCUMENT_ACCEPTED_IMMUTABLE`, so a valid ETA invoice is corrected with a credit note).
- **E-receipt** (B2C POS): receipt JSON v1.2 (`SC` sale, `RC` return with `header.referenceUUID`), `header.uuid` = SHA-256 hex of the canonical text with `uuid` = "",
  `header.previousUUID` = uuid of the previous receipt of the same POS (the core's `ein_hash_chain` row; the chain value of an e-invoice passes through unchanged),
  `seller.deviceSerialNumber` = `config.pos_serial`. Submitted with `POST {receipt_api}/api/v1/receiptsubmissions {receipts:[...], signatures?}`; status by
  `GET .../receiptsubmissions/{submission}/details`. `authority_reference` = `{receiptUuid}:{submissionUuid}`. QR = `{portal}/receipts/search/{uuid}/share/{time}#Total:..,IssuerRIN:..`
  (final immediately: `qr_is_final`). Deadline 24 h (`deadline_at`). Receipts cannot be cancelled: issue a return receipt (credit note).
- **Taxes**: T1 VAT only (default rate 14 = V009, 5 = V010, zero rated V001, exempt V003; the subtypes are configurable), `special_tax_amount` is refused (`EG_SPECIAL_TAX`).
  Amounts have 5 decimals on invoices, receipt tax 2 decimals.
- **Auth**: OAuth2 client credentials against `{id}/connect/token`; e-invoice = Basic client id/secret (+ `onbehalfof` header when `on_behalf_of_rin` is set, intermediary mode);
  receipt = POS headers (`posserial`, `pososversion`, `posmodelframework`, `presharedkey`) with the POS client id/secret. Tokens are cached until shortly before expiry.
  401/403/429/5xx and the 10-minute `DuplicateSubmission` window are `transient_error` (retried by the core with its backoff).
- **Credentials** (encrypted): `client_id`, `client_secret`, `pos_client_id`, `pos_client_secret`, `pos_preshared_key`, `signer_private_key_pem`, `signer_certificate_pem`,
  `signer_key_passphrase`, `signer_api_key`. **Config**: see `EG_CONFIG_FIELDS` in `eg-config.ts` (seller_rin, activity_code, issuer address, branch_id, item code, VAT subtypes, pos_serial, signer_mode ...).

### Signing (the production path) - IMPORTANT

ETA requires a CAdES-BES signature made with the taxpayer **eSeal certificate**, which normally lives on a USB token / HSM. A cloud backend cannot reach it. The adapter
serializes the document exactly like ETA (`document-serialization-approach`: upper-cased names, every value quoted, arrays repeat their name, `signatures` skipped),
hands the canonical **string** to a `SignerProvider` (`signCanonical(serialized): Promise<{signature_base64}>`) and puts the returned base64 CMS into `signatures[0].value`
(`signatureType` I). The CMS is detached, SHA-256 + RSA, with signing-certificate-v2 and signing-time as signed attributes (built in `eg-cms.ts` with the Saudi DER writer; no library).
`config.signer_mode` picks the implementation:

| mode       | class                             | use                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pem`      | `PemKeySigner` (node:crypto only) | the eSeal key + certificate exist as PEM files / from an HSM export. Put them in credentials `signer_private_key_pem`, `signer_certificate_pem` (+ `signer_key_passphrase`). Checks that the key matches the certificate and is RSA. Fine for a software certificate; an HSM that cannot export keys cannot use it.                                                                                                                                  |
| `external` | `ExternalSignerHttp`              | **recommended for a USB token / HSM**: a small signer service next to the token (owner operated) exposes `POST config.signer_url` with `{serialized, format:'CAdES-BES', hash:'SHA-256', encoding:'utf-8'}` (header `Authorization: Bearer <signer_api_key>`) and answers `{signature_base64}` (also accepted: `signature`, `value`). The service signs the string with the token (for example ETA's own signing tool or an OpenSSL/PKCS#11 script). |
| `none`     | -                                 | only valid for e-receipts with `sign_receipts=false` (receipt signature is optional [SEC])                                                                                                                                                                                                                                                                                                                                                           |

Signer failures are `transient_error` (the document stays queued); the secret never leaves the backend except to the owner's signer URL.

### Test mode (`config.mock=true`, `mock_reject=true`)

No network: `MockEtaClient` plays the identity service, the invoicing API and the receipt API. It is not a canned answer: it **verifies** the CAdES signature against the canonical text,
the receipt uuid (SHA-256) and the chain; `mock_reject` answers every document with a canned `rejectedDocuments`. A throw-away RSA key + self-signed cert (`MOCK-ETA-ESEAL`) signs in this mode,
so `signer_mode` and the PEM credentials are not needed. Steps: `/mnt/user-data/outputs/briefs/EIN_EG_TESTPLAN.md`.

### Verified / not verified (EG)

Verified here (no ETA access): serialization rules against the SDK text, receipt uuid + chain, totals/tax arithmetic, JSON shapes of documents and receipts, response interpretation,
the CMS structure (round trip through our own verifier; DER parsed with OpenSSL `asn1parse`), mock submit/poll/cancel. Harness: strict tsc clean, 62 jest-style cases (47 EG + 15 interface-ready).
eslint, real jest and `npm run build` were NOT run. NOT verified against ETA: hosts of production / pre-production (tagged [SEC]; the SDK prints only paths), the receipts API host (assumed = invoicing API host, override `receipt_api_url`),
`documentType` casing ("I" vs "i" [CONFLICT]), ETA's own validation of our CMS (certificate chain, `signing-certificate-v2` details), the invoice share-URL QR [KNOW], the cancel time window,
whether restaurants are on the e-receipt list (then `document_mode=invoice` is the only option), and the 150000 EGP person-buyer threshold for invoices (known for receipts).

### EG gaps

- One generic item code (`default_item_code`, EGS or GS1) for all lines: no per-item code registry (ETA wants registered codes; unregistered ones are rejected with a code error).
- A rejected receipt breaks the previous-UUID chain on ETA's side; `ReferenceOldUUID` handling is not implemented (resubmit issues a new identity and continues the chain).
- After a lost response, ETA's `DuplicateSubmission` window (10 min) can block a retry; the core retries later with backoff.
- A receipt older than 24 h needs an ETA late-submission request (not automated).
- No debit-note kind in the core: `D` is reachable only through the builder option `doc_type: 'D'` (specs), not from the POS/SAL flows.
- The receipt QR total prints 3 decimals as in the ETA example.
- Foreign currency documents are refused (`EG_CURRENCY`), only EGP.

## INTERFACE-READY COUNTRIES (DE, ES, PT, IT, FR, TR, AE, CN)

`GET /einvoicing/countries` returns, per country: `status:'interface_ready'`, `integration_model` (`direct_api | accredited_intermediary | certified_hardware_or_software | no_open_api`),
`required_from_restaurant[]`, `credential_fields[]`, `config_fields[]`, `legal_dates[]` (each ends with a source tag), `docs_urls[]`, `notes[]`. Implemented countries (JO, SA, EG) return the same
metadata with `status:'implemented'`. Data: `adapters/country-profiles.ts` (from `/mnt/user-data/outputs/einv_research/`, 2026-11-01).

Behaviour of `PUT /settings/:country`: credentials and config can be **saved** (credential keys and config keys are checked against the field specs, credentials encrypted, `enabled` stays false);
`enabled:true` and `POST .../actions/test-connection` answer `422 EIN_COUNTRY_NOT_IMPLEMENTED` with a message that names the missing integration, for example
"... cannot be enabled yet: the integration is missing (an AT-certified SAF-T / ATCUD module ...). Settings can be saved in advance." Sales of these countries are not queued (not enabled).

Source tags: `[OFF]` official source read, `[SEC]` secondary (vendor/press/law firm), `[MEM]` memory, `[CONFLICT]` sources disagree.

| Code | Model                          | Restaurant must obtain                                      | Key fields                                                                | Dates (tag)                                                                    | Uncertainty                                                                           |
| ---- | ------------------------------ | ----------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| DE   | certified_hardware_or_software | BSI-certified TSE, register at tax office                   | `tse_serial`, `tse_type`, cloud-TSE key                                   | receive 1.1.2025, issue 1.1.2027 / 1.1.2028 [SEC]                              | official sites not reachable; 250 EUR rule open [MEM]                                 |
| ES   | direct_api                     | qualified certificate (personal / representative / seal)    | `certificate_pem`, `certificate_key_pem`, `nif`, `regime`                 | VERI*FACTU 1.1.2027 / 1.7.2027 [SEC], postponement note to Oct 2028 [CONFLICT] | AEAT PDF read [OFF]; production URLs/QR to re-check; SaaS certificate delegation      |
| PT   | certified_hardware_or_software | AT-certified software, series registered at AT, WS sub-user | `at_subuser`, `at_password`, `atcud_series`                               | ATCUD/QR since 2023 [SEC], Portaria 195/2020 [OFF]                             | AT endpoints/auth/hash chain from memory [MEM]                                        |
| IT   | accredited_intermediary        | SDI accreditation or intermediary, RT device                | `sdi_channel_code`, `partita_iva`, channel certificate / intermediary key | SDI since 2019 [SEC]                                                           | Agenzia Entrate pages not reachable; specs 1.9.1 not read                             |
| FR   | accredited_intermediary        | contract with a PA/PDP, NF525 till compliance               | `pa_id`, `pa_base_url`, OAuth client id/secret, `siren`                   | receive 1.9.2026, issue 1.9.2026 / 1.9.2027 [SEC]                              | restaurant e-reporting model, AFNOR version [CONFLICT]                                |
| TR   | accredited_intermediary        | Mali Muhur, private integrator, YN OKC device               | `integrator_username/password`, `integrator_base_url`, `vkn`              | e-Arsiv for all 1.1.2027 [SEC]                                                 | weakest evidence, no standard integrator API                                          |
| AE   | accredited_intermediary        | ASP appointed in EmaraTax, TRN                              | `asp_api_key`, `asp_base_url`, `trn`, `peppol_participant_id`             | pilot 1.7.2026, 1.1.2027, 1.7.2027 [OFF]                                       | ASP accreditation rule MD 64/2025 vs 168/2026 [CONFLICT]; PINT-AE dictionary not read |
| CN   | no_open_api                    | tax-bureau account, Leqi-connected provider                 | `provider_name`, `provider_base_url`, app key/secret, `taxpayer_id`       | nationwide 1.12.2024 [OFF]                                                     | Leqi spec not public; B2C only on request                                             |

### IntermediaryAdapterBase - what a future accredited-provider adapter must implement

`adapters/intermediary-adapter-base.ts` is an abstract class (it implements `EinvoiceAdapter`, `implemented = true`). It is NOT wired to any provider: no provider has been chosen. It already provides
the provider fields (`provider_api_key` credential, `provider_name`, `provider_base_url` config), settings validation of them, the HTTP call (base URL + path, bearer header, timeout, network errors),
and the **status classification** (401/403 = `transient_error` EIN_PROVIDER_AUTH, 408/425/429/5xx = `transient_error`, polls never return `transient_error`, so a failed poll cannot cause a resend).

A subclass (for example `ItalySdiIntermediaryAdapter`) implements only:
`countryCode`, `displayName`, `usesIcv`; `extraCredentialFields()`, `extraConfigFields()`; `validateCountrySettings()` (tax id format, channel code ...);
`buildDocument()` (NeutralInvoice to FatturaPA / Factur-X / UBL-TR / PINT-AE / provider JSON, pure); `providerRequest(ctx)` (path, method, body of the send call);
`readProviderAnswer(status, body)` (-> `pending | accepted | rejected`, `authority_reference`, `qr_payload`, messages). Optional: `authHeaders()` (non-bearer providers), `providerStatusRequest()` (polling and the connection test), `providerCancelRequest()`.
Then follow the authoring guide (step 8): add to the module, remove the country from `COUNTRY_PROFILES`, add its metadata to `IMPLEMENTED_METADATA`. Providers that sign on the restaurant side (TR Mali Muhur) or need
a device (IT RT, TR OKC, DE TSE) need extra work beyond this base; it only covers the HTTP provider path. `interface-ready.spec.ts` shows a fake subclass.
