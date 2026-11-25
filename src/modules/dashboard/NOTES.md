# Dashboard (DSH) - W5_AUD_DSH_SEC

Read-only KPI module. No schema of its own: it reads `pos_invoices`, `pos_refunds`, `pos_orders`, `pos_order_lines`, `pos_payments`, `ses_variances`, `ses_cash_sessions`, `ses_shifts`, `ses_cash_movements`, `inv_reorder_alerts`, `inv_items`, `trf_transfers`, `hr_payroll_runs`, `acc_journal_entries`, `branches`.

## Files
`dashboard.module.ts`, `dashboard.controller.ts`, `dashboard.service.ts`, `dashboard.types.ts`, `dto/dashboard.dto.ts`.

## Endpoints (all GET, prefix /api/v1/dashboard)
| path | permission | notes |
|---|---|---|
| /branches | dashboard.view (any) | branches in the caller's scope, `current_branch_id`, `all_branches_allowed` (branch switcher) |
| /summary | dashboard.view | sales + orders + top_items + payments_mix always; cash_variance / low_stock / pending_approvals only if the caller also holds dashboard.operations.view (else `null`) |
| /sales | dashboard.view | totals per currency (invoices, subtotal, discount, service, tax, tip, gross, refunds, net, avg_ticket) + `by_day` |
| /orders | dashboard.view | count by status and type, `open_now` |
| /top-items | dashboard.view | `limit` (default 10) |
| /payments-mix | dashboard.view | per currency and method, `share_percent` |
| /branch-comparison | dashboard.view | one row per branch in scope, sorted by net sales |
| /cash-variance | dashboard.operations.view | per currency + last 10 flagged sessions |
| /low-stock | dashboard.operations.view | open `inv_reorder_alerts`, `limit` default 20 |
| /pending-approvals | dashboard.operations.view | cash movements, stock transfers, payroll runs, journal entries (journal entries only in tenant-wide view: header has no branch) |

Query (all optional): `branch_id`, `date`, `from`, `to`, `limit`. Nothing = today, where "today" is `(now() AT TIME ZONE branch.timezone_code)::date` per branch. `from`/`to` max 366 days. `branch_id` outside the scope -> 403 SCOPE_OUT_OF_BOUNDS. No `branch_id` = all branches in scope ("all branches" mode, FR-DSH-005).

## Decisions
- Money is grouped by `currency_code` (branches can differ); never summed across currencies. Strings with 4 decimals.
- Sales basis = `pos_invoices` by `business_date` (status issued and refunded both count as gross sales); refunds = `pos_refunds` status completed by their `business_date`; net = gross - refunds.
- Top item revenue = sum(qty * (unit_price + modifiers_total) - line discount) of active lines of orders in status paid/closed; order-level discounts are not spread over lines (approximate).
- Payments mix counts `pos_payments` status completed (refunds are not subtracted).
- Permissions: dashboard.view -> OWNER, GM, BRANCH_MANAGER, ACCOUNTANT, AUDITOR; dashboard.operations.view -> OWNER, GM, BRANCH_MANAGER, SHIFT_SUPERVISOR, AUDITOR (seed 073).

## Known gaps
No caching (each call is 3 to 8 aggregate queries; add a short TTL cache if the dashboard is polled), no per-user card layout (FR-DSH-008), no live SSE channel (FR-DSH-007; poll /summary), no cost / food-cost KPIs (FR-DSH-003 cost part), no drill-down links.
