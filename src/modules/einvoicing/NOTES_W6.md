# EIN wave 6 (W6_EIV_PRM_LOY_CRM) - rejection catalog, archive, retry policy

Migration `20261104150000_commerce_wave.ts`, seed `074_commerce_wave_permissions.ts`. Type-checked with a strict tsc harness (Nest/class-validator stubs, real knex/decimal.js typings); NOT run: npm build/lint/jest, any HTTP call, the migration against PostgreSQL.

## What changed

| FR / BR | What |
|---|---|
| BR-EIV-05 (audit A7 row FR-EIV-011) | Backoff is now 30 s, 60 s, 120 s ... capped at 30 min (was 60 s .. 6 h). Values live in the one-row table `ein_policy` (`backoff_base_seconds`, `backoff_max_seconds`), editable with `PUT /einvoicing/policy`; `loadRetryPolicy()` reads it on every transient failure (falls back to the SRS values if the table is unreadable). Max attempts stay `config.max_attempts` (default 8). The Saudi reporting-deadline cap (30 min) is unchanged. Specs `jordan.spec.ts` / `egypt.spec.ts` were updated to the new numbers. |
| FR-EIV-013 | Table `ein_rejection_reason_catalog` (named `ein_` like the module's other tables; the SRS calls it `eiv_`). Key = (country_code, error_code). Categories: data_error, credential_error, sequence_error, schema_error, duplicate, rate_limit, provider_outage, unknown. Seeded: 12 core `EIN_*` codes for JO/SA/EG plus JO 15, SA 31, EG 31 codes the adapters emit (and `INVALID_SELLER_TIN` with the SRS text). `GET documents` and `GET documents/:id` now return `rejection` = `{raw_code, raw_message, known, category, message_ar/en, suggested_action_ar/en, is_retryable, reason_id}`. The mapping is resolved at READ time, so a catalog row added later applies to historical documents. Unknown code => `known:false, category:'unknown'` with the raw code and raw message in full. `GET rejection-reasons/unmapped` lists raw codes of rejected/failed documents that are not in the catalog (the "tell the product team" list). |
| FR-EIV-018 / BR-EIV-11 | `ein_document_archive`: one append-only row per ACCEPTED document (trigger refuses UPDATE/DELETE; `ein_documents` already refuses DELETE and edits of accepted rows). Holds `content_sha256` (signed XML + authority response + QR + reference), `retention_until` (= accepted date + years of the country: `ein_policy.retention_years` 5 default, `retention_by_country`). A 60 s job (`EinArchiveJobsService`, `EIN_JOBS_DISABLED=true` stops it) archives new accepted documents; `POST archive/actions/run` and `POST documents/:id/actions/archive` do it by hand. `GET archive/export` builds CSV (index) or JSON (`include_payloads=true` adds signed XML, authority response and QR) for a period; before building it archives anything accepted in the period that is still missing. Every export writes `ein_audit` action `archive_export` (user, period, branch, country, format, count), listed by `GET archive/exports`. There is NO delete endpoint; `retention_elapsed` is informational. |

## Decisions / gaps (honest)

* The SRS asks for S3 Object-Lock storage and a separate retry queue; this single-restaurant backend keeps the documents in `ein_documents` (immutable by trigger) and the archive row proves integrity (hash) and retention. A physical copy to object storage is NOT done. Export is built in memory (max 20 000 documents per call, `EIN_ARCHIVE_RANGE_INVALID` above that); no ZIP of the separate XML files, no async export request table, no signed download link.
* The SRS writes archive audit to the central `audit_log`; here it is `ein_audit` (append-only, module's own), as for every other EIN action.
* Unknown-code alert to the product team is a list endpoint, not a push notification.
* `last_error_code` holds only the FIRST error code of a response; the catalog maps that code.
* No monthly rejection-reason report; `GET rejection-reasons/unmapped` and the documents list filter cover triage.

## Files (new)

`common/ein-policy.ts`, `policy/ein-policy.service.ts`, `rejection/ein-rejection.service.ts`, `archive/ein-archive.service.ts`, `archive/ein-archive-jobs.service.ts`, `dto/einvoicing-wave.dto.ts`, `einvoicing-wave.controllers.ts` (3 controllers, 11 endpoints).
Edited (additive): `einvoicing.constants.ts` (backoff defaults 30/1800, new error codes), `common/ein-retry.ts` (optional policy argument), `einvoice.service.ts` (reads the policy), `einvoicing.module.ts`, `documents/ein-documents.service.ts` (+ `rejection`), the two specs.

## Permissions (seed 074)

`ein.rejection_catalog.manage`, `ein.archive.view`, `ein.archive.export`, `ein.archive.manage`. OWNER, GENERAL_MANAGER, CFO: all; ACCOUNTANT, HQ_ACCOUNTANT, AUDITOR: archive view + export. Policy uses the existing `ein.settings.view/configure`; the catalog list uses `ein.document.view`.
