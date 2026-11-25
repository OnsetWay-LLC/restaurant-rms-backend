# SYSTEM TOOLS - Excel/CSV export, import, backup/restore, audit

Module `src/modules/system-tools` (registered in `src/app.module.ts`: 1 import line + 1 entry in `imports`).
Migration `20261103160000_system_tools.ts` (tables `sys_backups`, `sys_settings`, `sys_audit_events`, with `down`), seed `068_system_tools_permissions.ts`.

NOTHING WAS COMPILED OR LINT-RUN WITH THE REAL TOOLCHAIN (no network). Verified: the zip/xlsx/csv utilities and the specs run under Node (assert shim) and the XLSX opens in openpyxl; the SQL of the migration and the exact `pg_dump` / `pg_restore` flags were run against a local PostgreSQL 16; the whole module type-checks with `tsc --strict` against hand-written stubs of the external packages. Not run: `npm run build`, `npm run lint`, jest, any HTTP call.

## Files

```
system-tools.module.ts            @Global module, exports SysAuditService
common/zip.ts                     crc32 + zip writer/reader (node:zlib only)
common/xlsx-writer.ts             SpreadsheetML writer (+ spec)
common/xlsx-reader.ts             XLSX reader for imports
common/csv-writer.ts csv-reader.ts  UTF-8 BOM, quoting, formula guard / ; or , or tab
common/send-file.ts               sendFile(res,...) Content-Type + Content-Disposition (filename*=UTF-8'')
common/rows.ts rows.spec.ts       row helpers
common/xlsx-writer.spec.ts        zip + xlsx + csv specs (unzip the output and check parts)
export/export.service.ts export.controller.ts export.types.ts
export/exporters/*.ts             registry of exporters (inventory, purchasing, operations, accounting)
import/import.service.ts import.controller.ts import.dto.ts import.types.ts importers.ts
backup/backup.service.ts backup.controller.ts backup-jobs.service.ts backup.types.ts
audit/sys-audit.service.ts
dto/system-tools.dto.ts
```

## Endpoints (prefix /api/v1, Bearer required)

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | /exports | none (JWT) | catalog: only the exports the caller may download |
| GET | /exports/:key?format=xlsx\|csv&lang=en\|ar&...filters | the view permission of the mirrored list (table below) | same filters and branch scope as the list; returns the file |
| GET | /imports | none (JWT) | catalog of imports the caller may run, with columns |
| GET | /imports/:key/template?format=xlsx\|csv | create permission of the target | header-only template (+ "Instructions" sheet in xlsx) |
| POST | /imports/:key/actions/validate | create permission | multipart `file` (+ `sheet`); dry run, returns the row errors |
| POST | /imports/:key/actions/commit | create permission | multipart `file` (+ `sheet`, `skip_invalid`) |
| POST | /system/backups | `system.backup.manage` | pg_dump now, 201 |
| GET | /system/backups?page&limit&kind&status | `system.backup.manage` | list |
| GET | /system/backups/:id | `system.backup.manage` | one |
| GET | /system/backups/:id/download | `system.backup.manage` | stream, header `X-Backup-Sha256` |
| DELETE | /system/backups/:id | `system.backup.manage` | file + row |
| POST | /system/backups/:id/actions/restore | `system.backup.manage` | body `{confirm_phrase:'RESTORE', password}` |
| GET / PUT | /system/backup-settings | `system.backup.manage` | `backup_enabled, backup_hour, retention_days` |
| GET | /system/audit-events?action&actor_user_id&from&to&page&limit | `system.audit.view` | the audit trail of these tools |

15 routes in 3 controllers. `system.backup.manage` and `system.audit.view` are scope `tenant`. Seed 068: `system.backup.manage` -> OWNER only; `system.audit.view` -> OWNER, GENERAL_MANAGER, AUDITOR.

Export/import permissions are checked inside the service with `PermissionGuard.resolveDataScope` (the same function the guard uses for `scope:'any'`), because the permission depends on `:key`. A user without it gets the normal 403 `PERMISSION_DENIED` with `required_permission`. Import permissions declared `tenant` (`inv.item.configure`, `pur.supplier.create`) are checked with the tenant rule (an allow on a tenant assignment, no tenant deny), like the create routes.

## Exporters (21)

Services are fetched with `ModuleRef.get(Class, {strict:false})`, so no other module had to change its `exports`. Filters are validated with the SAME query DTO as the list endpoint (page/limit are replaced by the export loop); unknown query keys are ignored. Cap: `EXPORT_MAX_ROWS` (default 50000); when hit the file is partial: header `X-Export-Truncated: true` and a warning row on the "Info" sheet. Every xlsx has a last "Info" sheet (report, generated at/by, filters). CSV = first sheet only.

| key | permission | source called | extra filters |
|---|---|---|---|
| inventory-items | inv.item.view | InventoryItemsService.getItems | search, status (default active), branch_id |
| stock-balances | inv.balance.view | StockMovementsService.getBalances | item_id, branch_id, warehouse_id |
| suppliers | pur.supplier.view | SuppliersService.listSuppliers | search, status |
| purchase-orders | pur.order.view | PurchaseOrdersService.list | status, supplier_id, branch_id, warehouse_id, search, from, to, overdue |
| supplier-invoices | pur.invoice.view | PurchaseInvoicesService.list | status, supplier_id, match_status, payment_status, due_from, due_to, search |
| supplier-payments | pur.invoice.view | SupplierPaymentsService.list | supplier_id, from, to |
| input-tax-ledger | pur.report.view | PurchaseReportsService.inputTaxLedger (+ Summary sheet) | from, to, supplier_id, branch_id |
| customers | crm.customer.view | CRM CustomersService.list | q, segment, blacklisted |
| pos-invoices | pos.invoice.view | POS InvoicesService.list, day by day | branch_id, business_date or from/to (default last 7 days, max 93) |
| pos-refunds | pos.invoice.view | RefundsService.list, day by day | same |
| sales-invoices | sal.invoice.view | SalInvoicesService.list | customer_id, branch_id, status, collection_status, from, to, q |
| employees | hr.employee.view | EmployeesService.getEmployees | branch_id, employment_status, position_id, search |
| payroll-runs | hr.payroll.view | PayrollService.listRuns (+ branch scope filter) | year, status |
| journal-entries | acc.journal-entry.view | JournalEntriesService.listEntries | book_branch_id, status, entry_type, account_id, branch_id, from, to, search |
| trial-balance | acc.trial-balance.view | ReportsService.getTrialBalance | book_branch_id, from, to, branch_id, closing_mode, hide_zero |
| income-statement | acc.trial-balance.view | FinancialStatementsService.getIncomeStatement | book_branch_id, from, to, branch_id, hide_zero |
| balance-sheet | acc.trial-balance.view | FinancialStatementsService.getBalanceSheet | book_branch_id, as_of, branch_id, hide_zero |
| cash-flow | acc.trial-balance.view | FinancialStatementsService.getCashFlow | from, to (required), ... |
| equity-changes | acc.trial-balance.view | FinancialStatementsService.getEquityChanges | from, to (required), ... |
| vat-return | acc.trial-balance.view | FinancialStatementsService.getTaxReturn | from, to (required), ... |
| output-tax-ledger | acc.trial-balance.view | OutputTaxLedgerService.report (all pages + Summary sheet) | from, to (required), branch_id, book_branch_id |

Skipped / limits (list for the lead):
- POS invoice list returns max 200 rows per business day and has no paging; a day that reaches 200 marks the file partial. A real fix is a `page`/`from`/`to` on `GET /pos/invoices` (outside this module).
- `employees` export intentionally has NO national id, salary or bank data (the list endpoint does not return them either); a payroll-line export would need a separate, stricter permission.
- Not exported (no clean list service or not asked): stock movements ledger, goods receipts, SAL receipts/credit notes, menu, recipes, HR attendance. The registry makes each one a ~30 line entry (`export/exporters/*.ts`).
- Money columns are written as numbers (display format 3 decimals); an amount above 15 significant digits would lose precision in Excel (not realistic for JOD). CSV keeps the exact string.
- Dates of type `date` are written as plain dates; timestamps are shifted by `EXPORT_TZ_OFFSET_MINUTES` (default 180 = Jordan) before they are written.

## Imports (3)

| key | permission (scope) | calls | columns |
|---|---|---|---|
| inventory-items | inv.item.configure (tenant) | InventoryItemsService.createItem | sku*, name*, base_uom_code*, costing_method, accounting_class, allow_negative_stock, branch_code |
| suppliers | pur.supplier.create (tenant) | SuppliersService.createSupplier | name*, tax_registration_no, phone, email, payment_terms_days, category |
| customers | crm.customer.create (any) | CRM CustomersService.create | phone*, name*, consent_given*, consent_source, consent_version, email, dob, gender, acquisition_source |

- Not built: menu price update. The brief allowed it only if an existing service had a create method to call; a bulk price change is an update of existing items with its own approval/price-history rules, so it needs a decision from the menu owner first.
- Upload: `multipart/form-data`, field `file` (max 5 MB), `.xlsx` or `.csv` (detected by content). Max `IMPORT_MAX_ROWS` rows (default 2000). Header names are matched case-insensitively (`Base UOM Code` = `base_uom_code`); unknown columns are ignored and reported in `ignored_columns`.
- Validation = the SAME class-validator DTO the module's create route uses + lookups (unit/branch codes) + duplicates inside the file (sku, supplier name, customer phone). Rules that need the database (duplicate SKU already stored, duplicate phone) are applied by the service at commit and reported per row.
- Commit semantics (honest): all rows are validated first. Without `skip_invalid=true` one invalid row stops everything (422 `IMPORT_VALIDATION_FAILED`, nothing written). Valid rows are then created one by one through the service (each service opens its own transaction), so it is NOT one all-or-nothing transaction: a row refused by the service is reported `failed` and the others continue. The report lists `created / failed / skipped` per row number.
- A leading apostrophe our CSV export puts in front of `= + - @` is removed on import.

## Backup / restore (owner only)

- Backup = `pg_dump --format=custom --schema=<DB_SCHEMA> --no-owner` of schema `app`, run with `child_process.spawn` and an argument array (no shell). Excluded from the dump: `sys_backups`, `sys_settings`, `sys_audit_events` (so a restore never rewinds the list of backups or the audit trail; these tables have no foreign keys for the same reason).
- Connection: the same `DB_HOST DB_PORT DB_NAME DB_USER DB_PASSWORD DB_SCHEMA` the DatabaseService reads, through `ConfigService`. The password goes to the tool only as `PGPASSWORD` in the child's environment. `.env` is never read by this code beyond ConfigService.
- File: `<BACKUP_DIR>/rms-YYYYMMDD-HHmmss-<id8>.dump`, folder created with mode 0700, size and sha256 stored in `sys_backups`. Download re-sends the file as a stream. Row `kind`: `manual | scheduled | pre_restore`; `status`: `running | completed | failed`.
- Missing client tools -> 422 `BACKUP_TOOL_MISSING` (also for `pg_restore`). A failed dump -> 422 `BACKUP_FAILED` with the first 600 chars of the tool's stderr; a row is kept with status `failed`.
- One operation at a time: 409 `BACKUP_BUSY`. A row left `running` by a crash is marked `failed` after 3 hours (on boot).
- Restore order: `confirm_phrase` must be `RESTORE` (422 `RESTORE_CONFIRMATION_INVALID`) -> the owner's password is checked with the existing `PasswordService` against the logged-in user's hash (422 `RESTORE_PASSWORD_INVALID`, audited) -> `ALLOW_RESTORE` must be `true`, otherwise 422 `RESTORE_DISABLED` with step-by-step instructions -> file must exist and match its sha256 (404 `BACKUP_FILE_MISSING`, 422 `BACKUP_FILE_CORRUPT`) -> automatic `pre_restore` backup (if it fails, nothing is restored) -> `pg_restore --clean --if-exists --no-owner --single-transaction --exit-on-error --schema=<schema>` with `lock_timeout=30s`. Because it is one transaction, a failure (including a lock timeout because cashiers are connected) leaves the data untouched: 422 `RESTORE_FAILED` with `pre_restore_backup_id`.
- RISKS to read before enabling: (1) restore overwrites ALL restaurant data with the state at the backup time, including sessions and users, so everyone may be logged out; (2) `--clean` needs to DROP/CREATE the tables: set `BACKUP_DB_USER` / `BACKUP_DB_PASSWORD` to the migration/owner role if the runtime role cannot (the dump keeps GRANTs, so the runtime role keeps working after restore); (3) restoring a backup taken BEFORE a newer migration leaves the schema older than `knex_migrations` (infra schema) says - run restore only on the same code version; (4) objects outside schema `app` are not backed up; (5) keep backups off the same disk (copy them out), and treat the files as secrets: they contain every customer and employee record.
- Nightly job (setInterval every 10 minutes, like `CrmJobsService`): when `sys_settings.backup_enabled`, local hour = `backup_hour` and no attempt today -> scheduled backup; then retention: deletes `scheduled` and `pre_restore` backups older than `retention_days`, never the newest completed one; manual backups are never removed automatically. Default: disabled, hour 3, 30 days.
- `backups/` must be git-ignored: add `/backups` to `.gitignore` (and to the Docker build context ignore). The folder is NOT under `uploads/`, so it is not served by the static route.

## Audit

`sys_audit_events` + `SysAuditService.record()`. Actions written by this module: `export.download`, `import.validate`, `import.commit`, `backup.created|failed|downloaded|deleted|restore_denied|restore_started|restore_failed|restored|settings_changed`. See `/mnt/user-data/outputs/briefs/AUDIT_COVERAGE.md` and `EDIT_DELETE_COVERAGE.md` for the review of the other modules (no change was made to them).

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| BACKUP_DIR | ./backups (relative to the process cwd) | where dumps are stored |
| ALLOW_RESTORE | unset (= off) | must be `true` to execute a restore |
| BACKUP_DB_USER / BACKUP_DB_PASSWORD | DB_USER / DB_PASSWORD | role used by pg_dump / pg_restore |
| PG_BIN_DIR | unset (PATH) | folder of pg_dump / pg_restore |
| BACKUP_TIMEOUT_MINUTES | 30 | kill a dump/restore after this |
| EXPORT_MAX_ROWS | 50000 | row cap per export (100..500000) |
| EXPORT_TZ_OFFSET_MINUTES | 180 | shift for timestamps written to xlsx |
| IMPORT_MAX_ROWS | 2000 | rows per import file (10..20000) |

## Error codes

`EXPORT_NOT_FOUND`, `EXPORT_FORMAT_INVALID`, `EXPORT_FILTER_INVALID` (400); `IMPORT_NOT_FOUND` (404); `IMPORT_FILE_REQUIRED`, `IMPORT_FILE_INVALID`, `IMPORT_FILE_EMPTY`, `IMPORT_COLUMNS_MISSING`, `IMPORT_TOO_MANY_ROWS`, `IMPORT_VALIDATION_FAILED` (422); per-row codes in the commit report (`IMPORT_ROW_FAILED` or the service's own code such as `ITEM_SKU_DUPLICATE`); `BACKUP_NOT_FOUND` / `BACKUP_FILE_MISSING` (404), `BACKUP_BUSY` / `BACKUP_RUNNING` (409), `BACKUP_TOOL_MISSING`, `BACKUP_FAILED`, `BACKUP_FILE_CORRUPT`, `RESTORE_CONFIRMATION_INVALID`, `RESTORE_PASSWORD_INVALID`, `RESTORE_DISABLED`, `RESTORE_FAILED` (422).

## Known gaps / follow-ups

1. Run `npm run build`, `npm run lint` (prettier will reformat some long lines: `--fix` handles it) and `npm test`; the specs use only jest globals.
2. Nothing in other modules was changed. To add audit rows elsewhere, inject `SysAuditService` (global) - one call per mutation (see AUDIT_COVERAGE.md for the P1 list).
3. No rate limit on the restore password attempts (the global login throttling does not cover it); failed attempts are audited.
4. Multi-instance deployments: the busy flag and the nightly job are per process.
5. `GET /exports` and `GET /imports` have no static permission; they list only what the caller can use.
6. The scheduled backup runs inside the API process; for large databases move it to cron + `pg_dump` and keep this module for manual backups.
