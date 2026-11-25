# T1_REPORTS_IO - reports + export/import + Arabic PDF (wave 6)

NOT compiled with the real toolchain (no npm here). What was verified for real: the PDF engine (pdf-fonts, pdf-sfnt, pdf-arabic, pdf-pure, renderer, engines) type-checked under `strict + noUnusedLocals` with a stub harness; the pure engine produced PDFs (A4 portrait Arabic with PNG logo, landscape English, TTF and WOFF1 fonts) that `qpdf --check` accepts and that render correctly (RTL, shaped, ordered; checked as images and with pdftotext); the Chromium CLI path was run with the embedded font; `json-table.ts` has 14 passing assertions; shaping / bidi have 6 passing assertions. NOT verified: everything that needs Nest / Knex / PostgreSQL at runtime (bridge service, inventory hub SQL, importers, table entities) - they are written to the project conventions and must be built, linted and curl-tested (see briefs/T1_REPORTS_IO_TESTPLAN.md).

## 1. npm install needed
```
npm i @fontsource/cairo                 # REQUIRED for Arabic PDF on a server with no Arabic font (embedded in every PDF/HTML)
npm i playwright-core                   # OPTIONAL: Chromium engine (then: npx playwright-core install chromium)
npm i puppeteer-core                    # OPTIONAL alternative to playwright-core (needs CHROMIUM_PATH or a system Chrome)
```
Nothing else: the pure-JS PDF engine, the Arabic shaper, the WOFF reader, docx/xlsx/csv writers are in the repo. Without ANY of them, PDF still works if the machine has an Arabic TrueType font (Windows: Tahoma / Arial / Segoe UI are used automatically; Linux: Noto / DejaVu / FreeSerif).

## 2. PDF with Arabic - how it works and how to set it up
Order for `format=pdf` (REPORT_PDF_ENGINE=auto):
1. playwright-core (if installed) 2. puppeteer-core (if installed and a Chrome/Chromium binary is found) 3. Chromium / Chrome / Edge command line (`--print-to-pdf`, no npm package) 4. **pure-JS engine** (no browser at all) 5. 503 `PDF_ENGINE_UNAVAILABLE` with instructions (or print-ready HTML when `allow_html_fallback=true` / the setting `pdf_html_fallback`).
Chromium engines get the HTML with the font embedded (`@font-face` base64, family `ReportFont`), so they never depend on server fonts. The pure engine writes the PDF itself: Arabic joining (presentation forms + lam-alef), right-to-left layout and bidi ordering of Arabic / Latin / numbers, the font subset-free embedded as Type0 / CIDFontType2 (Identity-H, ToUnicode so text is searchable / copyable), letterhead with JPEG or PNG logo, title, filters, table with repeated header row and wrapped cells, totals row, note, certification stamp, printed-by line, footer and "page n of N".
Font lookup (first hit wins): `REPORT_FONT_PATH` (a .ttf/.woff file or a folder with regular + bold) -> package `REPORT_FONT_PACKAGE` -> `@fontsource/cairo`, `noto-naskh-arabic`, `noto-sans-arabic`, `tajawal`, `amiri`, `ibm-plex-sans-arabic` -> system fonts.
Env: `REPORT_PDF_ENGINE` auto|playwright|puppeteer|chromium|pure|html, `CHROMIUM_PATH`, `REPORT_FONT_PATH`, `REPORT_FONT_PACKAGE`, `REPORT_BRIDGE_BASE_URL`.
### Linux (Ubuntu / Debian)
```
npm i @fontsource/cairo                       # the Arabic font (embedded; nothing to install on the OS)
# optional best-quality engine:
sudo apt-get install -y chromium              # or chromium-browser
echo 'CHROMIUM_PATH=/usr/bin/chromium' >> .env
npm i playwright-core                         # optional, uses CHROMIUM_PATH
```
Docker: `apt-get install -y chromium fonts-noto-core` is optional; with only `npm i @fontsource/cairo` the pure engine already works. In a root container Chrome runs with `--no-sandbox` (already passed).
### Windows (Windows Server / desktop)
```
npm i @fontsource/cairo
# optional: Chrome or Edge is detected automatically (C:\Program Files\Google\Chrome\..., Edge); otherwise
set CHROMIUM_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe     (in .env: CHROMIUM_PATH=C:\Program Files\...\chrome.exe)
# no browser at all: nothing to do, the pure engine is used (Tahoma/Arial are found in C:\Windows\Fonts even without the npm font)
```
Check: `GET /api/v1/reports/output/capabilities` -> `pdf_engine.active` (playwright | puppeteer | chromium | pure-js | html), `pure_js_available`, `font_source`, `detail`. A produced file reports its engine in the header `X-Report-Engine`.
### Exact limits of the pure-JS engine
TrueType (glyf) or WOFF 1 fonts only: **woff2 and CFF ("OTTO") .otf are not readable** (fontsource ships both woff2 and woff; the .woff is used). Bidi covers Arabic words, Latin words, numbers with separators, brackets, mixed lines; it is NOT full UAX #9 (no embeddings / isolates / explicit marks). Arabic diacritics (tashkeel) are dropped; Quranic marks are not rendered. No kashida justification, text is start-aligned. Logo: JPEG (gray / RGB) or PNG 8-bit non-interlaced RGB / RGBA (palette / 16-bit / interlaced PNG logos are skipped, not an error). Fonts are embedded whole (about 200-600 KB per PDF). Table: column widths by content, cell text wraps, a single word longer than its column is hard-broken. No charts / images inside cells.

## 3. Reports: every report exportable as pdf / xlsx / docx / csv / html
Catalog kinds now: builder + export (engine, unchanged), custom (data-driven, unchanged) and **endpoint - now runnable for output**. `POST /api/v1/reports/output/report/:code` accepts every code of `GET /reports/output/catalog`; endpoint entries now answer `output_mode: "run"` with all five formats.
- `bridge/report-bridge.service.ts`: accounting / tax hub codes (`acc.trial_balance_levels`, `acc.year_over_year`, `acc.post_closing_tb`, `tax.sales_tax`, `tax.declaration_summary`, `acc.trial_balance`, `acc.general_ledger`, `acc.income_statement`, `acc.balance_sheet`, `acc.cash_flow`, `acc.equity_changes`) run through `ReportHubService.run` (their own printable document). Every other endpoint report calls its GET route **on this same server with the caller's own bearer token** (so guards, permission, branch scope and validation are the endpoint's own), reads every page of a paged answer (max 40 pages), and `bridge/json-table.ts` turns the JSON into the printable table (+ extra Excel sheets for further arrays, summary values as filter lines, `totals`). Path parameters (`:shiftId`, `:partyType`) are taken from `params`; every other `params` entry becomes a query parameter.
- `catalog/extra-endpoint-reports.ts`: 9 inventory report-hub reports + 47 report-like endpoints that were missing from the catalog (fixed assets, tax ledger, financial statements, bank reconciliation, delivery, loyalty, marketing, QR, returns, ratings, production yield, dashboard widgets ...). Spread into `ENDPOINT_REPORTS` by one line.
- `inventory/inventory-hub/`: the 9 inventory hub reports of the owner's screens as JSON endpoints `GET /inventory/report-hub/{stock-balances | movement-summary | item-card | expiry | batches | dead-stock | shortages | manual-adjustments | count-variances}` (own permission each, branch scope, 20000-row cap). Catalog codes `inv.hub_*`.
- `GET /reports/output/coverage`: every catalog report + custom report with `via` (engine | hub | bridge | custom), formats and `can_run` for the caller; `all_exportable`.
Self-check: `GET /reports/output/coverage` -> `all_exportable: true`; then `POST /reports/output/report/inv.hub_stock_balances {"format":"pdf"}`.

### Report-hub screens vs coverage (owner screenshots)
Accounting / tax / receivables hub: unchanged from R2 (`accounting/REPORT_COVERAGE.md`), now also in the catalog as runnable. Inventory hub: all 9 screens built here. Anything on a screenshot that is not an existing report endpoint does not exist in the code base; the coverage table in `REPORT_COVERAGE.md` plus the 9 inventory reports covers every hub screen the earlier waves listed. If a new screenshot arrives: add one `ep(...)` line to `catalog/extra-endpoint-reports.ts` (the endpoint exists) or one SQL view + `POST /reports/output/custom` (no code).

## 4. Data import / export (GET /data-io/coverage lists everything)
Added (table-driven, `system-tools/data-io/data-entities.t1.ts`): `warehouse-locations`, `menu-item-modifier-groups`, `menu-item-barcodes`, `menu-item-tax-groups`, `tax-exemption-reasons`, `crm-vip-tiers`, `fixed-asset-categories`, `attendance-shift-templates` (all with template, export, dry-run, commit, upsert) and export-only with a stated reason: `tax-rates` (dated + audited), `sales-price-agreements` (approval workflow).
Added (service based, `system-tools/import/importers.t1.ts` + `export/exporters/t1.exporters.ts`): **`opening-stock`** (stock receipts with source_type `opening_balance`, through `StockMovementsService.createMovement`: costing, batches, shelves, accounting entry) and **`journal-opening-balances`** (one row = one line; the file becomes ONE draft opening entry of the book through `JournalEntriesService.createEntry`; balance is checked at commit: an unbalanced file writes nothing and every row reports the error).
Already present before (verified, unchanged): menu items, modifier groups / options, categories, recipes WITH ingredients (`ingredients` column + second sheet), inventory items, suppliers, customers (service), employees, chart of accounts, tables / sections, warehouses, UOM units / categories, branch / channel prices, delivery price lists, promotions, gift cards, bank accounts, cost centers, users, roles (export), invoices / journals / payments (export, blocked reasons stated).
### Known gaps (with the reason)
- Customer / supplier opening balances: they are ledger positions of the parties; load them as lines of `journal-opening-balances` against the control accounts, or through opening invoices on the sales / purchasing screens (a party-level opening import needs the party ledger posting to accept a non-invoice source, not available).
- Combos (`mnu_combos` + slots + prices), loyalty rewards, promotions rules: multi-table documents; no flat-file form exists in the schema (export of the header tables only where already present).
- `journal-opening-balances` cannot validate the balance in the dry-run (the row-wise importer contract); the commit does.
- The loopback bridge needs the API reachable at `REPORT_BRIDGE_BASE_URL` (default `http://127.0.0.1:$PORT`); behind a TLS-only proxy set it to the internal http address. Failure: 503 `REPORT_BRIDGE_UNREACHABLE`.
- JSON-to-table output has no hand-made column order or Arabic labels for endpoints the project did not label (a built-in AR/EN dictionary covers about 90 common keys, others are humanised English). Hub reports and inventory hub have exact Arabic labels.
- Async (queued) runs of builder reports are unchanged; bridge reports run synchronously with a 60 s timeout per page.

## 5. Files
NEW: `print/pdf-fonts.ts`, `print/pdf-sfnt.ts`, `print/pdf-arabic.ts`, `print/pdf-pure.ts`; `bridge/{json-table,report-bridge.service,report-coverage.controller}.ts`; `catalog/extra-endpoint-reports.ts`; `../inventory/inventory-hub/{inventory-hub.dto,inventory-hub.service,inventory-hub.controller,inventory-hub.module}.ts`; `../system-tools/data-io/data-entities.t1.ts`; `../system-tools/import/importers.t1.ts`; `../system-tools/export/exporters/t1.exporters.ts`; this file.
EDITED (additive, originals in /tmp/orig_T1): `print/report-html.renderer.ts` (4 `export`s, `fontCss`, font-family), `print/report-print.types.ts` (`fontCss?`), `print/report-print.service.ts` (font css), `print/pdf-engines.ts` (puppeteer engine, `pure` choice, probe fields), `output/report-output.service.ts` (pure fallback, font css, capabilities), `output/document-source.service.ts` (bridge), `output/report-output.controller.ts` (authorization header, endpoint entries answer `run`), `catalog/report-definitions.ts` (spread), `reports-registry.module.ts` (2 providers/controllers), `src/app.module.ts` (1 module), `system-tools/data-io/data-entities.ts` (push + sensitive key), `data-io/entity-engine.service.ts` (updated_at set), `import/importers.n3.ts` (7 `export` keywords), `import/importers.ts` (push), `export/exporters/index.ts` (push).
No migration and no seed: no table, view or permission was added (every permission code used already exists; entities are active by default). The reserved prefixes 20261110120000 / 099 are unused.

## 6. Error codes (new)
`PDF_ENGINE_UNAVAILABLE` 503 (message now explains font / Chromium), `MISSING_PATH_PARAM` 400, `REPORT_BRIDGE_UNREACHABLE` 503, `REPORT_BRIDGE_NOT_JSON` 502, `INVALID_FILTER` 400 (inventory hub), the target endpoint's own error (status and body passed through), importer errors per row.
