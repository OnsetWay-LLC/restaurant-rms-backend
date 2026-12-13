# POS gaps — notes (2026-11-02)

Migration `src/database/migrations/20261102150000_pos_decision_gaps.ts`, seed `src/database/seeds/064_pos_gap_permissions.ts`.
Nothing could be compiled or run (no network): everything was syntax-checked with `tsc --noResolve` only. Run `npm run build && npm run lint` first.

## Endpoints added (prefix /api/v1)

| Method | Path                                                                           | Permission       | Notes                                                                                                                                                                                                                             |
| ------ | ------------------------------------------------------------------------------ | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | pos/orders/:id/actions/undo                                                    | pos.order.undo   | B9. Undoes only the LAST event of the order if it is `line_voided` / `discount_applied` / `comp_applied`, done by the same user, <= 10 s ago. Else 422 `POS_UNDO_NOT_ALLOWED`. Appends `operation_undone` (original event stays). |
| POST   | pos/orders/:id/notes `{text}`                                                  | pos.order.update | B18 append-only (DB trigger blocks UPDATE/DELETE). Returns `{items}`. Event `call_note_added`.                                                                                                                                    |
| GET    | pos/orders/:id/notes                                                           | pos.order.view   | B18                                                                                                                                                                                                                               |
| POST   | pos/orders/:id/split-equal/actions/create `{parts}`                            | pos.order.update | D1 creates N `pos_split_shares` (seat_no, amount; largest-remainder, sums exactly). Re-calling replaces the OPEN shares; 409 `POS_SHARES_ALREADY_PAID` if one is paid.                                                            |
| GET    | pos/orders/:id/split-equal/shares                                              | pos.order.view   | D1                                                                                                                                                                                                                                |
| GET    | pos/cheques/due?days=7&overdue=&branch_id=                                     | pos.cheque.view  | E5 pending (received/pending_deposit/deposited) cheques due within `days` + overdue; `overdue=true` = overdue only. Each item has `bucket: overdue                                                                                | due_soon`. |
| GET    | pos/cheques/reports?group=status\|due_date\|customer\|branch&from&to&branch_id | pos.cheque.view  | E6 (from/to filter on due_date)                                                                                                                                                                                                   |
| GET    | pos/cheques/bounced?branch_id                                                  | pos.cheque.view  | E6 bounced list with customer name and debt status                                                                                                                                                                                |
| GET    | pos/employees/:userId/risk?branch_id=                                          | pos.risk.view    | B14 score 0-100 (formula + weights in `orders/risk.service.ts` header and in the response `formula`)                                                                                                                              |
| GET    | pos/kitchen/tickets/archive?branch_id&from&to&order_id&limit                   | pos.kitchen.view | B19 history                                                                                                                                                                                                                       |
| GET    | pos/tips/pool?branch_id&date_from&date_to                                      | pos.tips.view    | B4 shared-by-hours pool (works for any branch; meaningful when tip_mode = shared_by_hours)                                                                                                                                        |
| GET    | work-periods/:shiftId/reports/z/print                                          | ses.report.view  | B15 self-contained RTL HTML (`text/html`), print or save as PDF. (The SES controller prefix is `work-periods`, not `shifts`.)                                                                                                     |

## Endpoints changed

- `POST pos/orders/:id/payments`: new optional `share_id` (D1: marks the share paid; amount must equal the share +-0.010, else `POS_SHARE_AMOUNT_MISMATCH`; `POS_SHARE_NOT_FOUND`, `POS_SHARE_NOT_OPEN`). Cheque branch now needs approval (E4) -> 422 `POS_CHEQUE_APPROVAL_REQUIRED {reason: new_customer|amount_over_threshold, threshold}` unless the caller has `pos.cheque.approve` or sends `approver_pin` (PIN or remote code) of someone who has it. Event `cheque_risk_approved`.
- `POST pos/cheques/:id/actions/bounce`: now creates an open `pos_customer_debts` row (counted by `CreditService.balance`), blacklists the customer (`is_blacklisted=true`, reason `bounced cheque <no>`; only if not already blacklisted; never auto-unset), notifies `pos.cheque.manage` holders of the branch (type `pos.cheque_bounced`). `replace` closes the debt as `settled`, `write-off` as `written_off`. Only when the cheque has a customer_id.
- `GET pos/orders/:id`: now also returns `call_notes` and `split_shares`.
- `GET/PUT pos/branch-settings/:branchId`: new fields `cheque_approval_threshold` (default 500.000), `cheque_alert_days` (3), `tip_mode` (individual|shared_by_hours), `qr_same_price` (true). BEHAVIOUR CHANGE: `sales_warehouse_id` is now only changed when sent (before: omitted = set to null). PUT now returns the full settings row.
- `POST work-periods` (shift open): response has `warnings: string[]`; `['ATT_NO_CHECK_IN']` when the user has no non-voided `check_in` today (att_check_ins via sec_users.employee_id). Never blocks. Exceptions reading attendance are swallowed (no warning).
- X/Z report `sales`: new keys `orders_opened_this_shift`, `collected_this_shift`, `carried_over_orders {count,total}`, `collected_from_previous_shifts` (old keys kept). Z carries what was open at close time (frozen in the snapshot).
- `POST pos/approvals/approve`: response has `approval_channel: 'pin'|'remote'`. Order events `credit_limit_overridden`, `discount_applied`, `comp_applied`, `line_voided`, `payment_reversed`, `refund_created` carry `approval_channel` (`null` when the actor approved with their own permission).
- Comp daily limit (B3) is now summed per WAITER (`pos_orders.responsible_user_id`) over the branch/business date; the limit compared is still the authorizer's `comp_daily_limit`.
- Inventory (C1): `POST/PATCH inventory/items` (allow_negative_stock true / changed) and `PUT inventory/settings` (allow_negative_stock) -> 403 `NEGATIVE_STOCK_OWNER_ONLY` unless the caller has an assignment with role_code OWNER. Files: `modules/inventory/settings/negative-stock-guard.ts`, items service/controller, settings service/controller (signature of `createItem/updateItem/updateSettings` gained a user param).
- B11 `PosMenuService`: for `qr_order` (and `pos_branch_settings.qr_same_price = true`, default) item/combo prices whose `price_source` is not `channel` are replaced by the dine_in price. If dine_in is disabled in the branch the QR prices are kept.
- A7: `ORDER_STATUSES`, `OrderStatus`, `PAYABLE_STATUSES` exported from `orders/orders.types.ts`; `payments.service.ts` uses it. (`EDITABLE_STATUSES` is now typed `string[]`.)
- B2: `DEFAULTS` in discount-policy: CASHIER 0 / comp 0, WAITER 10 / comp 0.

## Jobs (plain setInterval, 15 min tick, once per calendar day) — `orders/pos-jobs.service.ts`

- Cheque due alert (E5): per active branch, one notification `pos.cheque_due` (dedupe per branch+day) when pending cheques are due within `cheque_alert_days` (or overdue). Recipients: holders of `pos.cheque.manage` in the branch.
- Kitchen archive (B19): `sent/ready` lines with `sent_at` older than 30 days get a snapshot (`event=auto_archived`) and `kitchen_archived_at` (they leave the active `GET pos/kitchen/tickets`). Never deleted. Snapshots are also written when a line becomes ready / served / voided.

## Migration items

`pos_customer_debts`; `pos_branch_settings` + 4 columns; trigger `trg_ses_report_snapshots_frozen` (UPDATE/DELETE blocked); `pos_order_lines.kitchen_archived_at`; `pos_kitchen_ticket_archive`; `pos_order_notes` (+ append-only trigger); `pos_split_shares`.

## Seed 064

Permissions `pos.order.undo` (OWNER, GENERAL_MANAGER, BRANCH_MANAGER, SHIFT_SUPERVISOR, CASHIER, WAITER), `pos.cheque.approve` (OWNER, GM, BM, SHIFT_SUPERVISOR), `pos.risk.view` (OWNER, GM, BM). Default `pos_discount_policy` rows per branch (OWNER/SYSTEM_ADMIN/GM unlimited, BM 25/20, SUPERVISOR 10/15, WAITER 10/0, CASHIER 0/0) only if the table is empty.

## Other files touched outside src/modules/pos

`modules/notifications/notification-types.ts`: two new types `pos.cheque_bounced` (accounting/urgent), `pos.cheque_due` (accounting/action) — the frontend needs a sentence for them. `pos.module.ts` now imports `NotificationsCoreModule` and registers the new providers/controllers (the QR agent also edits this file: merge both).

## Not done / caveats

- B15 PDF endpoint: skipped, no PDF library in package.json. HTML print only.
- B9 undo: the undo of a void re-issues stock through `PosStockService.consume`, so it can fail with INSUFFICIENT_STOCK (409) like a normal send. Undo of partial voids merges the quantity back and marks the voided child line `removed`. Undo is not wrapped in the idempotency service.
- B9 undo of discount/comp uses `DiscountsService.remove` (existing); the check "still the last event" runs inside the order lock.
- E2: the debt is closed only by `replace` / `write-off`; a later receipt voucher does NOT reduce `pos_customer_debts` (accounting receipt vouchers are not linked to it). Customers without `customer_id` on the cheque get no debt/blacklist.
- E4 "new customer" = no `crm_customer_visits` row (not voided) joined to a paid/closed order other than the current one; a cheque without a customer always counts as new.
- B4: hours come from `att_daily_summaries.net_minutes` (users linked via `sec_users.employee_id`); days without a computed summary are not counted. `GET pos/tips` per-employee report is unchanged but now shows `tip_mode`.
- B14: score is advisory; the weights/caps are constants at the top of `orders/risk.service.ts`.
- D1: shares are not frozen against later changes to the order — recreate them if lines change before the first payment. Paying a share does not itself close the order; the normal full-payment rule still issues the invoice.
- B17 reads attendance tables directly (no import of the attendance module).
- Typing/lint was not verified by tsc/eslint (see top).
