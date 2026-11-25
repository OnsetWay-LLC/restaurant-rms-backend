# X1 - Branch data export ("backup of one branch from the head office")

Wave 7, agent X1. Migration `20261111140000_x1_branch_exports`, seed `104_x1_branch_export_permissions`.

## What it does
`POST /api/v1/system/branch-exports` starts an async job that copies **every row that belongs to one branch** out of
schema `app` into up to three files, all produced in ONE `REPEATABLE READ` transaction (one consistent snapshot):

| format | file | content |
|---|---|---|
| `xlsx` | `branch-<code>-<date>.xlsx` | one workbook, one sheet per table (Arabic title from the data-io catalog / a built-in list, else the table name), header row, index sheet first. A table longer than 1,048,575 rows continues on `<title> 2`. Streamed (verified with a 96 MB heap limit on 1.5 M rows). Cells are truncated at 32,000 chars (Excel limit); csv/dat are complete. |
| `csv` | `branch-<code>-<date>-csv.zip` | `csv/<table>.csv` (UTF-8 BOM, CRLF, NULL = empty cell, empty text = `""`), `csv/reference/<table>.csv`, `manifest.json`, `README.txt` |
| `dat` | `branch-<code>-<date>-dat.zip` | `data/NNN_<table>.dat` + `reference/NNN_<table>.dat` in PostgreSQL COPY text format (tab separated, `\N` = NULL, backslash escapes), `load.sql`, `load_safe.sql`, `manifest.json`, `README.txt` |

## Which tables (data driven, no hand-kept list)
The table list is derived at run time from the catalog (`information_schema.columns`, `pg_constraint`, `pg_index`):

1. `branches`: the branch row itself.
2. **Direct members**: any table with a uuid column named `branch_id` / `*_branch_id` (book_branch_id, from_branch_id, to_branch_id, source_branch_id, counterpart_branch_id, registered_branch_id, ...) or with a foreign key to `branches`. A row belongs when ANY of those columns equals the branch. Rows with NULL there are global and are not branch data. `default_branch_id` and `parent_branch_id` do not count.
3. **Indirect members**: tables without a branch column that have a foreign key to a member table (breadth first: warehouse -> location -> stock balance; order -> lines -> payments; account book -> accounts -> journal lines; employee -> contracts / payroll / attendance ...). A table with its own branch column is direct only (other branches' orders of a branch's customer are NOT pulled in). Foreign keys on actor columns (`created_by`, `approved_by` ...) and parents `sec_users`, `sec_roles`, `sec_permissions`, `restaurant_profile` never carry membership.
4. A **new table** that has a branch column or hangs under a member table through a foreign key is exported automatically.
5. **Reference rows** (`include_reference_rows`, default true): rows outside the branch that exported rows point to (head-office users in `created_by`, items, units, customers of other branches, the parent branch, the restaurant profile ...), followed to a fixed point. They go to `reference/` so the files load into an EMPTY database. For a member table, reference rows are the pointed-to rows that are not members. Not followed: nothing downward (children of reference rows are not exported).

Filters (applied to member rows, and so to everything under them):
* `include_archived=false`: hides rows with `deleted_at` / `archived_at` set, `is_deleted` / `is_archived` true, `status = 'archived'`. Default `true` = archived rows are part of the copy.
* `date_from` / `date_to`: applied only to tables that have a business date column (entry_date, order_date, business_date, voucher_date, invoice_date, ... ; created_at/occurred_at only for event/log/history/ledger tables). Master data without a date column is always exported whole. Children of date-filtered parents follow their parents.

## Secrets
* Tables never exported: `sec_sessions`, `sec_refresh_token_history`, `sec_password_reset_tokens`, `sec_email_verification_tokens`, `sec_mfa_*`, `sec_login_attempts`, PIN attempts, `loy_pins`, OTP / device-token tables, `*_idempotency_keys`, `cnx_request_log`, `dlv_webhook_events`, job/backup tables (`dio_*`, `sys_backups`, `sys_restore_requests`, `sys_branch_exports`), `sys_settings`, `knex_migrations*`. Lists and patterns are in `branch-export.plan.ts` (`EXCLUDED_TABLES`, `EXCLUDED_TABLE_PATTERNS`); the env var `BRANCH_EXPORT_EXTRA_EXCLUDED_TABLES` (comma list) adds more. The final list is in `manifest.excluded_tables`.
* Columns redacted (text/bytea/json columns whose name matches password, secret, token, api_key, credential, `*_enc`, `*_encrypted`, pin_hash, private_key, otp, signing_key, salt): NULL when nullable, otherwise a unique marker `!R:<24 hex>` (`{}` for json, `\x00` for bytea) so the NOT NULL / UNIQUE constraints still load. Users must reset their passwords after a restore; functional capability tokens (QR table tokens, rating links, tracking links) are invalid after a restore. Per table: `manifest.tables[].redacted_columns`.

## Loading into Postgres
`README.txt` inside the dat zip says it too. The tables must already exist (run the app migrations to the version in `manifest.last_migration`); nothing is created.
```
unzip branch-AMM-...-dat.zip -d bx && cd bx
psql -v ON_ERROR_STOP=1 -d <db> -f load.sql          # empty database (reference + branch rows)
psql -v ON_ERROR_STOP=1 -d <db> -f load_safe.sql     # database that already has the shared data / the original server: existing keys are skipped
```
* One transaction per script; tables in foreign-key order; `\copy app."t" ("cols") FROM 'data/NNN_t.dat'`.
* Foreign keys that point to rows loaded later (created_by, cyclic user/employee/branch references) are listed in `manifest.late_foreign_keys`; the script makes them `DEFERRABLE INITIALLY DEFERRED` before the load (needs the table owner) and `NOT DEFERRABLE` again after commit. A superuser may use `-v no_fk_checks=1` (session_replication_role = replica) instead.
* Generated / identity-always columns are not exported (recomputed); sequences of serial columns are re-synchronised at the end of the script.
* `load_safe.sql` stages each file in a temp table and inserts `ON CONFLICT DO NOTHING`.

Verified here on PostgreSQL 16 with a synthetic 15-table schema (cycles via created_by, ltree, bytea, jsonb, arrays, tabs/newlines/backslashes/Arabic, generated + identity columns, serial): load.sql into an empty db, load_safe.sql twice, load_safe on the source db, `-v no_fk_checks=1`, constraints restored to non-deferrable, md5 of text values identical.

## Endpoints (all tenant scope, permission `sys.branch_export.run`, seed 104: OWNER, GENERAL_MANAGER, CFO)
| method | path | body / query | result |
|---|---|---|---|
| POST | `/system/branch-exports` | `{branch_id (uuid), formats: ['xlsx'\|'csv'\|'dat', ...] (1..3, unique), include_archived? (default true), include_reference_rows? (default true), date_from? (YYYY-MM-DD), date_to?, note? (<=300)}` | 202, the job (`status: queued`) |
| GET | `/system/branch-exports` | `page, limit (<=100), status, branch_id` | `{items,total,page,limit}` (no manifest) |
| GET | `/system/branch-exports/:id` | | job + `progress` while running + `manifest` when completed |
| GET | `/system/branch-exports/:id/download` | `format=xlsx\|csv\|dat` (required when the job has several files) | the file (`X-Content-SHA256` header) |

Error codes: 404 `BRANCH_NOT_FOUND`, 404 `BRANCH_EXPORT_NOT_FOUND`, 404 `BRANCH_EXPORT_FORMAT_NOT_FOUND`, 409 `BRANCH_EXPORT_BUSY` (one export at a time), 422 `BRANCH_EXPORT_DATE_INVALID`, 422 `BRANCH_EXPORT_DATE_RANGE`, 422 `BRANCH_EXPORT_NOT_READY`, 422 `BRANCH_EXPORT_FORMAT_REQUIRED`, 422 `BRANCH_EXPORT_FILE_MISSING`, 400 validation, 403 permission (not tenant scope).

Job states: `queued -> running -> completed | failed`, later `expired` (files deleted after `BRANCH_EXPORT_RETENTION_HOURS`, default 72). A job left running by a crash is failed after 6 h by the maintenance tick (10 min interval).

## Audit
`sys_audit_events` + `aud_events` (module SYS) via `SysAuditService`: `branch_export.requested`, `.completed`, `.failed`, `.downloaded` (details: branch, formats, counts, sha256).

## Config
| env | default | |
|---|---|---|
| `BRANCH_EXPORTS_DIR` | `<cwd>/exports-branch` | where the files live (mode 0600, dir 0700) - keep it out of git |
| `BRANCH_EXPORT_RETENTION_HOURS` | 72 | file lifetime |
| `BRANCH_EXPORT_EXTRA_EXCLUDED_TABLES` | empty | extra tables to exclude |

## Files
NEW: `branch-export.plan.ts` (pure planning + COPY/CSV formats), `branch-export.runner.ts` (catalog loader, snapshot, key sets, reference closure, cursor streaming, sinks, load scripts, manifest), `zip-file-writer.ts` (streaming ZIP, data descriptors), `xlsx-stream-writer.ts`, `branch-export.service.ts` (job table, lifecycle, download), `branch-export.controller.ts`, `branch-export.dto.ts`, `branch-export.titles.ts`, `branch-export.spec.ts`, migration `20261111140000_x1_branch_exports.ts` (table `sys_branch_exports`), seed `104_x1_branch_export_permissions.ts`.
EDITED: `src/modules/system-tools/system-tools.module.ts` (+1 controller, +1 provider, +2 imports; additive).

## Needs / assumptions (read before the first live run)
* The runtime DB role needs `TEMP` privilege (the PostgreSQL default for PUBLIC) and a pool of at least 2 connections (progress is written on a second connection while the snapshot transaction is open).
* The loader of `load.sql` needs the table owner (or a superuser) for the `ALTER CONSTRAINT` step; otherwise use `-v no_fk_checks=1` as superuser.
* ZIP32 limits: one file < 4 GiB. A larger one fails with `ZIP_ENTRY_TOO_LARGE` (use a date range). The xlsx keeps ~1 M rows per sheet.
* Cost: the reference closure runs one `INSERT .. SELECT` per foreign key from a member table to a reference table (hundreds on the full schema). Expect minutes, not seconds, on a big branch; `include_reference_rows=false` skips it.

## Known gaps / not verified
* NOT run against the real 640-table schema or through the real `pg` driver/knex (no npm here). Verified: strict `tsc` (noUnusedLocals) of all new files with stubs, 9 unit tests, and the runner end-to-end against a local PostgreSQL 16 through a psql-backed shim of `trx.raw`. First live run: check `manifest.excluded_tables`, `manifest.late_foreign_keys` and the table list for surprises.
* Membership through a foreign key follows parents breadth first (level by level); a table whose ONLY link to the branch is through a non-member table (e.g. only to shared items) is not branch data and is not exported (its used rows come as reference rows).
* Cross-branch rows that exported rows point to inside MEMBER tables (e.g. another branch's warehouse in a transfer) are included as reference rows, but their own children are not.
* Check constraints / triggers of the target database run on load (e.g. append-only triggers on UPDATE do not matter, INSERT triggers that renumber would).
* Secrets are removed, so a restored database needs password resets and re-entry of provider credentials.
* Sheet titles in Arabic exist for the data-io entities plus ~45 core tables; others show the table name (the index sheet maps sheet -> table).
