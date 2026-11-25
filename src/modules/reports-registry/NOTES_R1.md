# reports-registry - R1_RPT_DIO additions (wave 2)

Migration `20261105170000_report_catalog_dio`, seed `083_report_catalog_dio_permissions`. Everything is additive: wave-1 routes (`certified-catalog`, `template`, `issued`, `verify/:code`) are untouched.

## Layout
- `print/` : `report-html.renderer.ts` (pure HTML, A4, RTL, standalone), `pdf-engine.ts` (swap point), `branding.service.ts` (letterhead), `report-print.service.ts` (render + `rpt_exports` record).
- `catalog/` : `report-definitions.ts` (catalog), `report-builders.ts` (SQL), `report-engine.service.ts` (validate / run / async / print), `role-matrix.service.ts`.
- `reports-engine.controller.ts` : all new routes under `/api/v1/reports`.

## PDF
No PDF library exists in package.json and there is no network. Default engine `HtmlPrintEngine` returns print-ready HTML (`Content-Type: text/html`, file extension `.html`; the browser prints to PDF, `autoprint=true` opens the print dialog). Swap point: provider token `REPORT_PDF_ENGINE` (`createPdfEngine`). `REPORT_PDF_ENGINE=playwright` loads `playwright` lazily; if it is not installed it falls back to HTML (logged). `rpt_exports.format/engine` tell which one produced the file.

## Letterhead
Resolution: branch profile (`rpt_print_profiles`, branch_id) over company profile (branch_id NULL), then wave-1 `rpt_template`, then `restaurant_profile`. Logo: profile logo, else published `mnu_branding.logo_path`; embedded as data: URI. Footer: generated-by-system line + copyright (default `ONSET WAY 2026`).

## Routes (all `JwtAuthGuard + PermissionGuard`)
| Route | Permission |
|---|---|
| GET `reports/catalog`, `filters/presets`, `runs`, `runs/:id`, `runs/:id/result`, `runs/:id/print`, `exports`, `branding`, `export-print/:key` ; POST `print`, `runs/:id/actions/cancel`, `:code/runs`, `:code/print` | `report.print` (any) + per-report permission checked in service |
| PUT `branding`, POST `branding/logo` | `report.branding.manage` (tenant) |
| GET `role-matrix?format=xlsx\|csv\|html` | `sec.role_matrix.export` (tenant) |

## Catalog
Kinds: `builder` (14 SQL reports, sync or async), `export` (every system-tools exporter, runs sync), `endpoint` (existing per-module routes listed for discovery only; `runnable=false`). Catalog shows only reports whose permission the caller holds.

## Async
`POST :code/runs` with `mode` auto|sync|async. Builder reports go async when `mode=async` or the range exceeds `max_sync_days` (default 62): 202 + `run_id`, row in `rpt_report_runs`, executed by `setImmediate` and a 15 s timer tick. The caller's DataScope is stored in `branch_scope` so the run is scoped without the session. Runs fail with `TIMEOUT` after 30 min; results are cleared after 7 days; max 20000 stored rows (`truncated=true`). Only the owner sees a run.

## Filters
Common schema: date_from/date_to (<=366 days), branch_id, channel, payment_method, as_of. Errors: `INVALID_FILTER`, `INVALID_RANGE`, `RANGE_TOO_LARGE`, `REPORT_NOT_FOUND`, `REPORT_NOT_RUNNABLE`, `RUN_NOT_FOUND`, `RUN_NOT_READY`, `RUN_NOT_CANCELLABLE`, `CERTIFY_FORBIDDEN`, `REPORT_NOT_CERTIFIABLE`.

## Certified print
`GET reports/export-print/:key?certify=true` reuses wave-1 `CertifiedReportsService.issue` (needs `report.certified.issue`; only for CERTIFIABLE_REPORTS). The stamp (serial, verify code, hash) is printed; the QR is drawn client-side from `data-qr-payload`.

## Env
`REPORT_PDF_ENGINE` (html default | playwright).

## Known gaps
- Not real PDF by default (HTML swap point).
- Multi-sheet exports print the first sheet only.
- Favorites, scheduled reports, free report builder, currency_mode not built.
- `inv.valuation` uses the current moving-average cost (no historical cost as of date).
- Endpoint-kind paths were taken from a controller scan; verify before the frontend relies on them.
- Not compiled or run against the real toolchain (see testplan).
