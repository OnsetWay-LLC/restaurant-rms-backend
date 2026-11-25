# system-tools - W5 additions (AUD + DIO + RPT hook)

Existing files edited additively (originals in /tmp/orig_W5_AUD_DSH_SEC): `system-tools.module.ts`, `audit/sys-audit.service.ts` (mirrors every row into `aud_events`), `export/export.service.ts` + `export.controller.ts` (`certify=true`), `backup/backup.service.ts`, `backup.controller.ts`, `backup.types.ts`, `dto/system-tools.dto.ts`. New: `audit/audit-log.service.ts`, `audit.interceptor.ts`, `audit.controller.ts`, `audit.dto.ts`, `audit-jobs.service.ts`, `backup/backup-crypto.ts`, `backup/restore-approval.service.ts`.

## AUD - unified audit log
- Table `aud_events` (module, action, entity_type, entity_id, actor, branch, severity, before_data, after_data, details, ip). Append-only: trigger `aud_append_only` blocks UPDATE, DELETE and TRUNCATE (also installed on `sys_audit_events`). The only deletion path is the retention purge, which sets `app.aud_purge=on` inside its own transaction.
- Writers: (1) `AuditInterceptor` (global, APP_INTERCEPTOR) records every successful POST/PUT/PATCH/DELETE under: `/security` (not `/security/mfa`), accounting masters (`/accounting/accounts|account-mappings|books|periods|settings|fiscal-years|fiscal-year-closes`, `/organization/exchange-rates`), inventory (`/inventory/items|warehouses|warehouse-supply-links|settings`), HR (`/hr`, `/employee-advances`), POS (`/pos/terminals|approvals|auth|users|discount-policy|branch-settings`, not `pin-login`) and `/approvals`. For entity routes (`roles/:id`, `users/:id`, `inventory/items/:id`, `warehouses/:id`, `accounts/:id`, `books/:id`, `terminals/:id`, `hr/employees/:id`, `hr/positions/:id`, exchange rates) the row is read before and after (before_data / after_data); role permission replacement and user-role assignment store the permission / assignment sets and the diff. Keys matching password, pin, secret, token, otp, hash, api_key, approval_code ... are stored as `[redacted]` (plus `aud_settings.extra_redact_keys`). (2) `SysAuditService.record()` mirrors into module SYS. (3) Any service: inject `AuditLogService` (exported globally) and call `record({module, action, entityType, entityId, actorUserId, branchId, before, after, details})`.
- Sensitive reads (FR-AUD-005): `GET /hr/employees/:id`, `/hr/employees/:id/end-of-service`, `/hr/payroll-runs/:id/lines`, `/customers/:id`, `/purchasing/suppliers/:id` write `<route>.read` (switch off with `log_sensitive_reads=false`).
- Action names: route segments without params, then create|update|delete, e.g. `security.users.roles.create`, `security.roles.permissions.update`; `.../actions/<name>` routes use `<name>` (e.g. `accounting.journal-entries.approve`).

| method path | permission | notes |
|---|---|---|
| GET /audit/events | sec.audit.view | filters actor_user_id, module, action (prefix), entity_type, entity_id, branch_id, severity, q, from, to, page, limit |
| GET /audit/events/export | sec.audit.view | CSV, max 10000 rows, the export itself is audited |
| GET /audit/events/:id | sec.audit.view | 404 AUDIT_EVENT_NOT_FOUND |
| GET /audit/my-activity | any logged-in user | own rows only, from, to, page, limit (FR-AUD-014) |
| GET /audit/retention-policy | sec.audit.view | |
| PUT /audit/retention-policy | sec.audit.configure | `retention_days` 90..3650 (default 730), `log_sensitive_reads`, `extra_redact_keys[]` |

Job: `AuditJobsService` checks every 6 h (first after 1 min), purges rows older than `retention_days` at most once per ~20 h (`AUDIT_PURGE_DISABLED=true` turns it off).

## DIO - encrypted backups
- `sys_settings.backup_encrypt` (PUT /system/backup-settings) or `encrypt:true` on `POST /system/backups`. AES-256-GCM streaming (`RMSENC01 | iv | ciphertext | tag`), file `*.dump.enc`, sha256 of the encrypted file. Key from env `BACKUP_ENCRYPTION_KEY` (64 hex chars or 32 bytes base64); `BACKUP_ENCRYPTION_KEY_ID` (default `k1`) is stored per backup (`key_id`). Rotation: change KEY + KEY_ID and keep the old one as `BACKUP_ENCRYPTION_KEY_<OLD_ID_UPPER>`. Missing key -> 422 `BACKUP_ENCRYPTION_KEY_MISSING` (create) / `RESTORE_KEY_MISSING` (restore). Restore decrypts to a temporary file in the backup folder and deletes it afterwards (422 `RESTORE_DECRYPT_FAILED` on wrong key / tampering, before any data is touched).
- The new tables `aud_events`, `aud_settings`, `rpt_issued_reports`, `rpt_serial_counters`, `sys_restore_requests` are excluded from the dump like the other sys_ tables, so a restore never reverts the audit trail or the report registry.

## DIO - second-person restore approval
Setting `sys_settings.restore_requires_approval` (default false, so the current behavior is unchanged). When on, a restore must send `approval_request_id` of an approved request:
1. `POST /system/backups/:id/restore-requests {reason}` (system.backup.manage) -> pending, valid 24 h; one open request per backup (409 RESTORE_REQUEST_EXISTS).
2. Another person with `system.restore.approve` (OWNER and GENERAL_MANAGER): `POST /system/restore-requests/:rid/actions/approve|reject {note?}`. The requester gets 403 `RESTORE_SELF_APPROVAL` (also a DB CHECK). Approval is valid 2 h.
3. `POST /system/backups/:id/actions/restore {confirm_phrase, password, approval_request_id}`: 422 `RESTORE_APPROVAL_REQUIRED` / `RESTORE_APPROVAL_INVALID`; the request is consumed (`executed`) just before the safety backup and restore start. Password + ALLOW_RESTORE checks stay.
`GET /system/restore-requests[?status]`, `GET /system/restore-requests/:rid` (system.restore.approve), `POST /system/restore-requests/:rid/actions/cancel` (requester, system.backup.manage). Every step is audited (`backup.restore_requested|approved|rejected|restore_request_cancelled`, `backup.restore_denied` with reason approval).

## Known gaps
6/12-hour backup frequency (DIO-009), sandbox / periodic test restore, off-site copy, full-export controls (DIO-013), notification to approvers, AUD-005 for routes outside the five listed, AUD-013 suspicious-pattern alerts, AUD-010 new-device alerts, pdf export.
