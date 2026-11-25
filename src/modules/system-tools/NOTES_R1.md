# system-tools - R1_RPT_DIO additions (wave 2)

Same migration/seed as reports-registry. Old `/exports` and `/imports` routes are unchanged (additive only).

## Layout (`data-io/`)
`data-entities.ts` (table-driven registry), `entity-engine.service.ts` (template/export/import for registry entities), `data-io.service.ts` (registry listing merged with the old exporters/importers, import jobs), `export-jobs.service.ts` (async/full exports), `data-io.controller.ts`, `backup/backup-schedule.service.ts`.
Edited existing files (originals in /tmp/orig_R1_RPT_DIO): `export/export.service.ts` (+`collectExport`, `exporterKeys`, `buildCollected`; `run()` untouched), `export/exporters/index.ts` (+entity exporters), `system-tools.module.ts`, `backup/backup-jobs.service.ts` (interval).

## Entities
Import+export: menu-categories, menu-items, modifier-groups, modifier-options, table-sections, tables, departments, positions, leave-types, exchange-rates (insert only). Export-only: chart-of-accounts, branches, warehouses, uom-units, promotions, gift-cards*, stock-movements, pos-shifts, pos-payments, leave-ledger*, leave-balances*, recipes (*sensitive). Wave-1 service importers (inventory-items, suppliers, customers) are delegated to `ImportService` and are not atomic (`atomic:false` in the response). Sensitive service exports: employees, payroll-runs, customers, journal-entries, supplier-payments.

## Import
`POST data-io/entities/:key/import/validate|commit` (multipart `file`, fields `on_duplicate=insert_only|skip|upsert`, `all_or_nothing` default true, `sheet`). Validate runs the real writes in a rolled-back transaction. A savepoint per row; with all_or_nothing any row error rolls everything back (`IMPORT_ROLLED_BACK`). Every run is recorded in `dio_import_jobs` and the audit log. `PUT entities/:key/active` toggles an entity (`dio_entity_settings`).

## Full export (FR-DIO-013)
`POST data-io/export-jobs`. Full = `full_export` flag, or >=2 sensitive entities, or >=8 entities. Needs `dio.export.full.request`, reason >=10 chars and the requester password (MFA only if `DIO_FULL_EXPORT_REQUIRE_MFA=true`). A different user with `dio.export.full.approve` approves (self-approval blocked, DB CHECK). The file is generated on the requester's first download (their permissions/scope apply), watermarked (Info sheet + last row of each sheet), 1 download, expires 2 h after approval, deleted 60 s after download. Non-full jobs need `dio.export.create` and are generated at once.

## Backup schedule
`GET/PUT system/backup-schedule` (`system.backup.manage`), `backup_interval_hours` 6|12|24 in `sys_settings`. Below 24 the existing job runs when `now - last_auto_backup_at >= interval`; 24 keeps the daily-hour logic.

## Env
`EXPORT_JOBS_DIR`, `DIO_FULL_EXPORT_REQUIRE_MFA`.

## Known gaps
Chart of accounts and recipes are export-only (multi-table/multi-book rules); service-importer upsert and atomicity limits; `rpt_`/`dio_` tables are included in backups; nothing was compiled or run against the real toolchain/DB.
