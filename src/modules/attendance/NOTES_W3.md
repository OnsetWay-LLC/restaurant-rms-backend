# W3_HR_SES — ATT notes (FR-ATT-022 carry-over / expiry / rollover job, FR-ATT-018 pro-rata)

## Files
NEW: `leaves/leave-rollover.service.ts` (policy, run, expiry, 6-hourly timer), `leaves/leave-rollover.controller.ts`, `leaves/leave-proration.ts`, `leaves/dto/leave-rollover.dto.ts`.
EDITED: `attendance.module.ts` (controller + provider), `leaves/leave-balances.service.ts` (pro-rata + carry on allocate; new ctor param `LeaveRolloverService`), `leaves/leaves.types.ts` (ledger types, LeaveType fields).

## Endpoints (prefix /api/v1/attendance)
| Method | Path | Permission |
|---|---|---|
| GET | leave-carry-over-policies | att.leave_ledger.view |
| PUT | leave-types/:id/carry-over-policy | att.leave_type.configure (tenant) — body `carry_over_enabled`, `carry_over_max_days` (null = all), `carry_over_expiry_months` (1-24, default 3) |
| GET | leave-rollover/carry-overs?year&employee_id | att.leave_ledger.view |
| POST | leave-rollover/run | att.leave_entitlement.configure — body `{year?}` (the NEW year) -> `{carried_employees, carried_days, expired_records, expired_days}` |

No new permission codes. Existing routes unchanged (additive).

## Behaviour
- Policy is per leave type, OFF by default (product owner's answer to "carry limit / grace per type" is still open).
- Carry: for year Y entitlements that exist, the balance (allocated - used) of Y-1 (capped by carry_over_max_days) is ADDED to allocated_days of Y; ledger `carry_over`; one `att_leave_carry_overs` row per (employee, type, Y) = idempotent. Also applied when an entitlement of Y is allocated later (`allocate` / `bulk`), so allocation order does not matter. Not carried when the grace already ended or the employee is terminated.
- FIFO (BR-ATT-35): the carried days are consumed first, so at `expires_on` (Jan 1 Y + grace months) the unused carried part is `carried - min(carried, used)`; it is removed from allocated_days with ledger `carry_over_expiry` (negative). Existing consumption code is untouched.
- Job: `LeaveRolloverService` timer every 6 h runs `run()` for the current year (no lock; every step idempotent).
- Pro-rata (BR-ATT-28): when allocation uses the type default days (no explicit `allocated_days`) and the employee was hired in that year, days = annual x (days from hire date to Dec 31, inclusive) / days in year, rounded to 0.5. Ledger reason `Pro-rata for hire date ...`. Explicit `allocated_days` is never prorated. Hired after the year -> 0.

## Gaps
- Carry-over is per leave type, not per branch (SRS says branch grace; no branch-level leave settings exist).
- Rollover uses `current_date` of the DB server (UTC) for expiry.
