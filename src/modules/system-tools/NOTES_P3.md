# P3 - misc fixes (A1, B1, E1, G1) - 2026-11-11

Migration: `20261111130000_p3_misc_fixes.ts` (sys_idempotency_keys, hr_contracts.salary_applied_at, att_monthly_sheets.zero_work_reason). No seed needed (seed 103 is unused: no new permissions).

## A1
| bug | fix | file |
|---|---|---|
| UOM base-unit 500 / category | `PUT /units-of-measure/items/:id/base-unit`: 409 `BASE_UNIT_ALREADY_LINKED` when the unit is already an alternate link; 422 `CATEGORY_MISMATCH` when the new base is in another category than the current base | uom/uom-item-units.service.ts |
| audit events missing | AuditInterceptor prefixes added: `/org/departments`, `/organization/restaurant|branches|cost-centers`, `/units-of-measure`, `/document-numbering`, `/glue`, `/notifications/announcements`, `/sales`, `/delivery`, `/payments`, `/connectors`, `/marketing`, `/direct`, `/geo`, `/map`. Provider webhooks (`/payments|delivery|marketing/webhooks`) are skipped. Modules: ORG UOM NUM GLU NTF SAL DLV PAY MKT DIR GEO MAP. Before/after rows for departments and branches. | system-tools/audit/audit.interceptor.ts |
| `/audit/events?from=2026-13-99` 500 | `applyFilters` throws 422 `INVALID_DATE` for a non-real date (events, export, my-activity) | system-tools/audit/audit-log.service.ts |
| numbering `?year` ignored | `PUT /document-numbering/settings/:docType?year=YYYY` now scopes next_number to that year's counter; prefix/digits together with `year` -> 422 `YEAR_SCOPE_NEXT_NUMBER_ONLY` | document-numbering.service/controller |
| glue unknown branch / cost centre | 404 `BRANCH_NOT_FOUND` / `COST_CENTER_NOT_FOUND` (was 400) | glue/glue-status.service.ts |

## B1
- Recurring transfer `run-now`: a due schedule (`next_run_on <= today`) advances to its next date; a not-yet-due one keeps its date.
- Transfer submit `INSUFFICIENT_STOCK`: `shortages[].line_id` = first line of the item, plus `line_ids[]`.
- Inventory reversal: the reversal entry gets `reverses_entry_id`, the original entry becomes `reversed` (`reversed_by_entry_id`). EDITED accounting/inventory-posting/inventory-posting.service.ts (needed for the link; no behaviour change otherwise). A group with several movements marks the original once.
- Idempotency: `src/common/idempotency/idempotency-fingerprint.interceptor.ts`, global (registered in SecurityAccessModule providers). For every POST/PUT/PATCH/DELETE with an `Idempotency-Key` header it stores sha256(method+params+query+body) per (user, key, route) AFTER a successful answer; same key + same route + different request -> 409 `IDEMPOTENCY_KEY_REUSED`. Identical request still reaches the endpoint (which replays as before). Failed (4xx) requests store nothing, so a corrected retry with the same key works. Rows older than 7 days are purged opportunistically.

## E1
- Batch reversed: order gets a history row `batch_reversed`, order detail shows warning `PRODUCTION_BATCH_REVERSED`, `yield-trend` excludes orders whose batch is reversed. Order status stays `closed` (its closing journal is NOT reversed - see gaps).
- `apply-to-menu` without an approved version: 409 `NO_APPROVED_VERSION`, menu item allergens untouched. Message of `NO_APPROVED_VERSION` in setAllergens clarified.
- Cost per unit = total / `yield_qty` (what production uses). `total_output_qty` is no longer a costing denominator (response `output_qty` now shows yield_qty).
- `POST .../ingredients` and version create: 409 `DUPLICATE_INGREDIENT` (old data with duplicates keeps the warning).
- Production order `start`: 409 `INSUFFICIENT_STOCK` with `shortages[]` for non-optional ingredients.
- `GET /recipes/:id/availability`: `menu_item_name(s)` fall back to mnu_items.name / names.

## G1
- Contract create/renew: base salary of the employee changes only when `start_date <= today`; future renewals are applied by `applyDueContractSalaries()` (called from every contract read and at payroll calculate) using `hr_contracts.salary_applied_at`.
- Payroll calculate: employees without an approved monthly sheet are skipped; response has `skipped[]` (`employee_id, employee_code, full_name, branch_id, sheet_status, reason`). If nobody has an approved sheet -> 422 `ATTENDANCE_NOT_APPROVED` as before. Their pending deductions/advances/tips stay pending.
- SoD (attendance/approval-sod.ts, switch = `acc_settings.allow_self_approval`): leave manager stage != HR stage; advance HR stage != manager stage; monthly sheet HR stage != manager stage (403 `SAME_APPROVER_BOTH_STAGES`); disciplinary approve by creator -> 403 `SELF_APPROVAL_NOT_ALLOWED`.
- Monthly sheet with scheduled > 0, worked = 0, no absence, no leave: approve needs body `{ "reason": "..." }` else 422 `ZERO_WORKED_DAYS_REASON_REQUIRED`; reason saved in `zero_work_reason`.
- Short-leave conversion `run`: only employees whose own branch = `branch_id`.

## Edited existing files (see EDITED_FILES.txt) / known gaps
- Not done: G1 BUG-5/7/8/9, E1 BUG-7/9/10, B1 reservations-ignored-by-issue (Med, out of the brief), A1 BUG-7/8/9.
- Payroll still reads `hr_employees.base_salary` (no salary history): re-running a past month after a raise uses the new salary.
- E1: reversing a closed order's batch does not reverse the order's close journal; reopen the order first if that matters.
- Idempotency fingerprint uses the raw body before ValidationPipe; keys longer than 100 chars are ignored by the check.
