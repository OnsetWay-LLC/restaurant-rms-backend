# W3_HR_SES — HR notes (ADV policy / eligibility / percent plan / follow-up / reschedule / defer, HRM-018 tips)

Migration `20261104120000_hr_ses_wave.ts`, seed `071_hr_ses_wave_permissions.ts` (shared with ATT and SES parts).

## Files
NEW: `advances/advance-policy.service.ts`, `advance-followup.service.ts`, `advance-extras.controller.ts`, `advance-schedule.ts`, `dto/advance-policy.dto.ts`; `tips/` (module, controller, service, dto).
EDITED (additive): `advances/advances.{module,service,types,repository}.ts`, `advance-deductions.service.ts`, `dto/create-advance.dto.ts`, `dto/hr-approve-advance.dto.ts`, `payroll/payroll.{service,module}.ts`.

## Endpoints (prefix /api/v1)
| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | employee-advances/policies | hr.advance.view | all policies in scope |
| GET | employee-advances/policy?branch_id | hr.advance.view | `{policy, effective}` |
| PUT | employee-advances/policy | hr.advance_policy.configure | body: branch_id? (omit = default), is_active, max_amount_type none/fixed/percent_of_salary, max_amount_value, min_service_months, max_concurrent, max_installments, max_percent_of_salary, percentage_base gross/net, min_net_salary, max_deferrals, enforcement block/warn. Returns `{policy, existing_over_limit}` |
| POST | employee-advances/eligibility-check | self (hr.advance.create) | `{employee_id?, amount}` -> `{status, reasons[], max_allowed_amount}` |
| GET | employee-advances/dashboard | hr.advance.view | `?branch_id&date_from&date_to` |
| GET | employee-advances/overdue | hr.advance.view | `?branch_id&page&limit` |
| GET | employee-advances/me/summary | self | balance + next installment |
| GET | employee-advances/requests/:id/plan-changes | hr.advance.view | audit of reschedule / defer |
| POST | employee-advances/requests/:id/actions/reschedule | hr.advance.repayment_plan.amend | plan_type installments/single_payment/percent_salary, installments_count, percent_of_salary, first_due_month, reason |
| POST | employee-advances/requests/:id/lines/:lineId/actions/defer | hr.advance.installment.defer | months (1-6, default 1), reason |
| GET/PUT | hr/tip-distribution-settings | hr.tip.view / hr.tip.manage | method equal/by_hours_worked/by_role_weight, include_service_charge, role_weights[] (sum must be 100) |
| POST | hr/tip-distributions/preview | hr.tip.view | no save |
| GET/POST | hr/tip-distributions | hr.tip.view / hr.tip.manage | create = draft with shares |
| GET | hr/tip-distributions/:id | hr.tip.view | shares + warnings |
| POST | hr/tip-distributions/:id/actions/recalculate \| cancel | hr.tip.manage | draft only / not yet paid |
| POST | hr/tip-distributions/:id/actions/approve | hr.tip.approve | feeds payroll of `period_month` |

Changed existing routes (all additive): `POST employee-advances/requests` accepts `override_reason`; `.../actions/hr-approve` accepts `plan_type: percent_salary` + `percent_of_salary`.

## Error codes
ADVANCE_NOT_ELIGIBLE (422, `reasons[]`), OVERRIDE_NOT_ALLOWED (403), INSTALLMENTS_EXCEED_POLICY, PERCENT_EXCEEDS_POLICY, PLAN_INVALID, NOTHING_TO_SCHEDULE, INVALID_FIRST_DUE_MONTH (422), INSTALLMENT_ALREADY_DEDUCTED (409), DEFERRAL_LIMIT_REACHED (422, suggests reschedule), INVALID_ADVANCE_STATUS (409), EMPLOYEE_TERMINATED (422), POLICY_MAX_AMOUNT_REQUIRED (422); tips: TIP_WEIGHTS_NOT_100, TIP_WEIGHTS_DUPLICATE_ROLE, TIP_POOL_OVERLAP (409), TIP_POOL_EMPTY, TIP_NO_ELIGIBLE_EMPLOYEES, PAYROLL_ALREADY_POSTED (409), TIP_POOL_APPLIED (409), INVALID_TIP_POOL_STATUS (409), TIP_ALLOCATION_MISMATCH.

## Decisions
- No policy row (or inactive at the branch) = no eligibility checks: behaviour before this wave is unchanged until HR configures a policy. Branch policy wins over the default (branch_id NULL).
- Eligibility: service months, max amount (fixed or % of base salary), concurrent open advances (pending_manager, pending_hr, approved, disbursed), net salary left after the SMALLEST installment (amount / max_installments) >= min_net_salary. `enforcement=block`: not_eligible needs `override_reason` + `hr.advance.override_eligibility` (stored on the request: eligibility_override_reason/by/at, status `overridden`); `warn`: allowed, result stored.
- Percent plan: HR approval builds a PROJECTED schedule (percent x base salary per month, last line = remainder, max 60 months) so dashboards/overdue work. At payroll the installment is recomputed = percent x that month's gross (or net, `percentage_base` copied from the policy), capped by the balance; only ONE installment per percent advance per run. On payroll approve the line is closed at the amount really taken and the later lines are rebuilt from the balance left (`AdvanceFollowupService.regenerateProjection`). A salary of zero -> one line for the whole balance.
- Overdue (BR-ADV-15): upcoming line of a disbursed advance whose month is before the current month, or a partially deducted line of a past payroll.
- Reschedule/defer never change lines that took money (paid_amount > 0); numbers continue after the highest installment_number; every change is logged in `adv_plan_changes`.
- Tips: source = POS (tips: completed `pos_payments.tip_amount`; service charge: issued `pos_invoices.service_charge`), hours = `att_daily_summaries.net_minutes` of the branch (leavers included). Shares in 0.0001 units, remainder to the biggest shares first (sum exact). Payroll adds a separate earning `tips` (outside the social security base). Journal: the tips part is debited to `tips_payable` (POS credits it) instead of `salaries_expense`; if the book has no tips_payable mapping it stays in expense.

## Known gaps
- BR-ADV-05 high-amount extra approval tier (finance manager) NOT built (not in the W3 list).
- FR-ADV-010/011 are executed directly by a holder of the permission (no employee request + approver step; BR-ADV-12 "same or higher level" is role based). Employee-initiated requests are deferred.
- "deferred_no_salary_data" status of FR-ADV-006 not needed: the percent is computed inside the payroll run itself.
- Tip shares of employees with no payroll line in the month (e.g. terminated before it) are NOT paid by the payroll; `warnings` on the detail shows `LEAVER_SHARE_NOT_IN_PAYROLL` (separate settlement is manual).
- Tips settings are per branch (no tenant default row); refunds of tip payments are not subtracted.
- Not verified by running: no npm/tsc here; a strict tsc pass with a wildcard shim for third-party modules was clean on the new files.
