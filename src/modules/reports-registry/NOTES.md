# Certified reports registry (RPT) - W5_AUD_DSH_SEC

Scope: FR-RPT-015..018 (header/footer template, certification phrase, verification stamp with QR payload, issued-reports registry, public verify). It is applied to the system-tools exports; it is NOT the single report engine of the SRS (no `/reports/{code}/runs`, no PDF) - the per-module endpoints stay.

## Files
`reports-registry.module.ts`, `certified-reports.service.ts`, `reports-registry.controller.ts` (authenticated), `reports-verify.controller.ts` (PUBLIC), `dto/reports-registry.dto.ts`. Tables (migration 20261104140000): `rpt_template` (single row, pre-filled from restaurant_profile), `rpt_issued_reports`, `rpt_serial_counters` (serial per year, no sequence so no sequence grant needed).

## How a report is certified
`GET /api/v1/exports/<key>?certify=true[&format=xlsx|csv][&lang=ar]` for key in `trial-balance, income-statement, balance-sheet, cash-flow, equity-changes` (list in `CERTIFIABLE_REPORTS`). Needs the export's own view permission AND `report.certified.issue` (403 CERTIFY_FORBIDDEN; 422 REPORT_NOT_CERTIFIABLE for other keys). ExportService (system-tools) computes a SHA-256 of the figures (key + filters + sheet columns + raw cell values; independent of the generation time), registers the issue (`serial_no` RPT-2026-000001, 16-char `verify_code`) and:
- xlsx: the Info sheet gets the organization header (name, legal name, tax number, address, phone, note) on top and, at the bottom, the certification phrase, serial, verification code, URL, QR payload, hash and footer text.
- csv and xlsx: response headers `X-Report-Serial`, `X-Report-Verify-Code`, `X-Report-Verify-Url`, `X-Report-Qr-Payload`, `X-Report-Sha256` (exposed to CORS). The frontend/PDF layer draws the QR from `X-Report-Qr-Payload`.
- audit: `export.download` carries `certified_serial`; `reports.certified.issue` is written to the unified audit log.

## Endpoints
| method path | permission | notes |
|---|---|---|
| GET /reports/certified-catalog | report.issued.view | certifiable keys + export URLs |
| GET /reports/template | report.issued.view | header, footer, phrases, verify_base_url |
| PUT /reports/template | report.template.manage | partial update, audited with before/after |
| GET /reports/issued | report.issued.view | filters report_key, status, from, to, page, limit |
| GET /reports/issued/:idOrSerial | report.issued.view | row + `stamp` |
| POST /reports/issued/:idOrSerial/actions/revoke | report.issued.revoke | body `{reason}` (5..300) |
| GET /reports/verify/:code?h=<hash prefix> | PUBLIC | 200 `{valid,status,serial_no,report_key,title,issued_at,params,branch_id,row_count,content_sha256,hash_match,org_name,revoked_at}`; 404 `REPORT_NOT_FOUND`; 429 `VERIFY_RATE_LIMITED` (60/min/IP, in memory) |

Error codes: ISSUED_REPORT_NOT_FOUND 404, ISSUED_REPORT_ALREADY_REVOKED 422, REPORT_TEMPLATE_MISSING 404, CERTIFY_UNAVAILABLE 422.

## Decisions / limits
- The public verify route shows no issuer, no data and no revoke reason. `hash_match` is true when `h` (16..64 hex chars) is a prefix of the stored hash; the QR payload already carries the first 16 chars.
- `verify_base_url` (template) or env `PUBLIC_BASE_URL` builds the URL; without either the URL is relative (`/api/v1/reports/verify/CODE`), so set it before printing.
- Which reports: only the five financial statements above (decision for question 2 of the audit; widen `CERTIFIABLE_REPORTS`). Real PDF is not produced (needs a library); the stamp data is ready for the print/PDF layer.
- The hash proves the figures at issue time; the registry row is never edited except revoke.
