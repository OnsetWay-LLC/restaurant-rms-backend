# DLV operations and settlement (D1_DLV, wave 2)

Migration `20261105140000_delivery_ops_settlement.ts`, seed `080_delivery_ops_permissions.ts`. Code in `ops/`.
Type-checked with a stub harness (`/tmp/d1-h`: real knex + decimal.js typings, stubbed Nest/auth/accounting). NOT run: npm build/lint/jest, the migration against PostgreSQL, any HTTP call.

## Files (all new, in `ops/`)
`ops.common.ts` (settings, helpers, events bus, ports), `ops.constants.ts`, `dto/ops.dto.ts`, `dlv-orders.service.ts`, `dlv-dispatch.service.ts`, `dlv-driver-cash.service.ts`, `dlv-platform-orders.service.ts`, `dlv-statements.service.ts`, `dlv-reconciliation.service.ts`, `dlv-cycles.service.ts`, `dlv-reports.service.ts`, `dlv-admin.service.ts`, `dlv-ports.ts`, `dlv-ops-jobs.service.ts`, `dlv-ops.controllers.ts`, `dlv-settlement.controllers.ts`.
Edited (additive): `delivery.module.ts` (copy in /tmp/orig_D1_DLV). Lists: `/tmp/orig_D1_DLV/EDITED_FILES.txt`, `NEW_FILES.txt`.

## Tables (prefix dlv_)
ops_settings (1 row), holidays, orders, order_history, attempts, trips, assignments, driver_cash_movements, driver_settlements, webhook_events, platform_orders, platform_order_lines, platform_order_stock, statement_templates, statements, statement_lines, recon_items, disputes, cycles, payouts, payout_allocations, provider_tax_roles, tax_invoices. Sequences `dlv_order_no_seq`, `dlv_cycle_no_seq` (granted in the migration).

## Endpoints (/api/v1/delivery/...)
| Method path | Permission | Notes |
|---|---|---|
| POST orders | order.create | Idempotency-Key header; body branch_id, pos_order_id?, customer_id?, address_id or address{}, recipient_*, subtotal (or from POS lines), discount_total, payment_mode, source. Zone resolved via zones.resolve (422 DLV_ADDRESS_OUT_OF_ZONE / DLV_BELOW_MIN_ORDER / DLV_PHONE_INVALID) |
| GET orders, orders/board, orders/:id | order.view | |
| POST orders/:id/actions/transition {to,reason?,occurred_at?,latitude?,longitude?,cash_collected?} | order.manage | state machine; 422 DLV_INVALID_TRANSITION; 403 DLV_TERMINAL_STATE |
| POST orders/:id/actions/force-status | status.force | |
| POST orders/:id/actions/fail / decide / cancel | order.manage | decide: retry / return_to_store / cancel; 422 DLV_MAX_ATTEMPTS_REACHED unless delivery.retry.override |
| POST orders/:id/actions/adjust-promise {add_minutes,reason} | promise.adjust | keeps original_promised_at |
| PATCH orders/:id/address | order.manage (+address.change_late after leaving) | |
| GET dispatch/board, dispatch/suggestions, dispatch/orders/:id/candidates | dispatch.view | batching: radius and window from settings |
| POST dispatch/assign, dispatch/trips, dispatch/orders/:id/unassign | dispatch.assign | 409 DLV_ALREADY_ASSIGNED, 422 DLV_DRIVER_AT_CAPACITY |
| POST dispatch/orders/:id/reject | order.manage | driver refuses |
| POST driver-cash/float, /handover | float.issue / settlement.manage | |
| GET driver-cash/drivers/:id/position?branch_id | settlement.view | |
| POST driver-cash/settlements (Idempotency-Key), GET list/:id, POST :id/actions/reverse | settlement.manage / view / approve_variance | 422 DLV_VARIANCE_EXCEEDS_TOLERANCE |
| POST webhooks/:providerId | PUBLIC, HMAC | X-Signature (hex, optional `sha256=`), X-Event-Id; 401 DLV_WEBHOOK_BAD_SIGNATURE; duplicates answer 200 duplicate:true |
| GET webhook-events, POST webhook-events/:id/actions/retry | provider_order.view / manage | |
| POST platform-orders (manual), GET, GET :id | provider_order.manage / view | 409 DLV_PLATFORM_ORDER_EXISTS; 422 DLV_PRICE_OVERRIDE_FORBIDDEN |
| POST platform-orders/:id/actions/accept / reject / status / cancel | provider_order.manage | |
| POST platform-orders/:id/actions/post-revenue | cycle.post | retry of revenue entry |
| GET/POST statement-templates; POST statements/import, statements/manual; GET statements, :id, :id/lines, :id/summary; POST :id/actions/void, :id/actions/reconcile | statement.view / import, recon.manage | CSV is sent as text in `csv_text` (JSON limit 1 MB) |
| GET recon/summary, recon/items; POST recon/items/:id/actions/resolve, escalate | recon.view / manage | |
| GET/POST disputes; POST disputes/:id/actions/progress, decide | recon.view / dispute.manage / dispute.approve | |
| GET cycles, :id, :id/preview, :id/three-way, :id/checklist; POST :id/actions/post, reverse, classify-residual, close | cycle.view / post / close | |
| GET/POST payouts; POST payouts/:id/allocations; POST allocations/:id/actions/void | cycle.view / post | |
| GET reports/aging, reports/sla, reports/platform-performance | report.view | |
| GET/PUT ops-settings; GET/POST holidays; DELETE holidays/:date; GET/POST providers/:id/tax-roles | ops.configure / tax_invoice.manage | |
| GET tax-invoices; POST tax-invoices/:id/actions/result | cycle.view / tax_invoice.manage | |

## Error codes
DLV_INVALID_TRANSITION, DLV_TERMINAL_STATE, DLV_USE_FAIL_ACTION, DLV_USE_DISPATCH, DLV_ORDER_VERSION_CONFLICT, DLV_ALREADY_ASSIGNED, DLV_DRIVER_NOT_AVAILABLE, DLV_DRIVER_AT_CAPACITY, DLV_NOT_READY_FOR_DISPATCH, DLV_MAX_ATTEMPTS_REACHED, DLV_ADDRESS_LOCKED, DLV_PHONE_INVALID, DLV_BELOW_MIN_ORDER, DLV_POS_ORDER_*, DLV_NO_OPEN_SHIFT, DLV_VARIANCE_EXCEEDS_TOLERANCE, DLV_SETTLEMENT_IMMUTABLE, DLV_WEBHOOK_*, DLV_PLATFORM_ORDER_EXISTS, DLV_UNMAPPED_ITEMS, DLV_PRICE_*, DLV_PO_INVALID_STATE, DLV_STATEMENT_UNBALANCED / DUPLICATE / COLUMN_MISSING, DLV_CYCLE_LOCKED_PERIOD (409), DLV_CYCLE_HAS_OPEN_ITEMS, DLV_SETTLEMENT_UNBALANCED, DLV_CYCLE_HAS_UNMATCHED / OPEN_DISPUTES / NOT_POSTED / OUTSTANDING / REJECTED_INVOICES, DLV_ALLOCATION_EXCEEDS_PAYOUT / CYCLE, DLV_SELF_APPROVAL, DLV_TAX_ROLE_RETROACTIVE.

## Jobs (plain timer, 30 s, `DLV_JOBS_DISABLED=true` stops it)
mark late orders; expire unanswered platform orders (accept_deadline); retry failed webhook events with backoff 10/30/120/600/1800 s then dead_letter.

## Decisions
* `dlv_orders` is a separate table linked 1:1 to `pos_orders` (optional) and to `crm_customer_addresses`; a POS order of type delivery is linked, standalone orders (call center) also work. Totals come from the POS lines or from the request.
* Promise time = confirm time + default prep + moving average of dispatch wait (last 20) + zone ETA + safety margin; original kept on manual bump; SLA is judged against the original.
* Driver availability `on_delivery` is derived from active orders (assigned/picked_up/out_for_delivery) vs `max_concurrent_orders`.
* Driver cash JE (one per settlement): Dr cash_drawer (cash returned beyond the float), Cr accounts_receivable (COD collected), difference to cash_short / cash_over. Float issue itself has NO entry (drawer to driver only tracked in dlv_driver_cash_movements). POS must therefore leave COD delivery sales on accounts_receivable.
* Platform order money: expected commission via existing `CommissionsService.simulate`; commission tax from provider terms; `expected_net_payout = items_total - commission - commission_tax - promo_share - other_fee_share`. Revenue entry at delivered (Dr delivery receivable, or cash_drawer if restaurant collects; Cr sales_food_delivery net of tax, Cr vat_payable) at the gross value (BR-16); a posting failure never blocks delivery (stored in revenue_post_error, retry endpoint).
* Settlement entry (one per cycle, idempotent by cycle): Dr provider commission expense, input_vat, discount_promotions, bad_debt_expense (written-off lines), rounding (cash_short/over); Cr provider receivable by the charges. The net stays on the receivable until the bank receipt allocation entry (Dr bank GL account or cash_main, Cr receivable). Difference to the declared payout within `rounding_tolerance` goes to cash_short/over, beyond it 422.
* Reconciliation compares system order vs statement line (amount, commission, tax, promo/fees, net) with `price_tolerance` of the provider terms; taxonomy codes in `DIFF_TAXONOMY`. Big resolutions (over `dispute_approval_threshold`) need a second user (`delivery.dispute.approve`).
* Due date = period_to + settlement_grace_days, moved to the next day that is not a weekend day (default Fri,Sat) nor in `dlv_holidays`.
* Stock: on accept the mapped menu items' recipe ingredients are issued (source_type `dlv_platform`). Cancel before cooking returns them (reversal); cancel while cooking/ready keeps them as waste and records the responsible party.

## Wiring / gaps (honest)
1. **rawBody**: HMAC is computed over the raw body. Enable `NestFactory.create(AppModule, { rawBody: true })` in `main.ts` (not touched). Without it the parsed JSON is re-serialised, which only matches if the platform sends compact JSON. Webhook payload is the "generic" adapter (`normalizeGeneric`); real platform adapters (Talabat, Jahez...) are not built: add one function per platform next to it.
2. **Outbound to the platform** (accept / reject / cancel) is `PlatformOutboundPort` with a log-only default (`dlv-ports.ts`); no network call.
3. **E-invoicing (FR-DLV-027)**: roles (agent / reseller / none, never retroactive) and `dlv_tax_invoices` requests are built; `TaxInvoicePort` default leaves them `pending`. EinvoiceService has a closed list of source types (`pos_invoice`, `sal_*`), so a `dlv_platform_order` source needs one line in `einvoicing.constants.ts` + mapper; then bind `TAX_INVOICE_PORT` to an adapter. Outcome can be recorded by `POST tax-invoices/:id/actions/result`.
4. **Approvals engine**: its document types are a closed union, so disputes/write-offs use their own two-person approval (`dlv_disputes.kind='approval'`) instead of `/approvals`. Moving them to the engine needs a new `ApprovalDocumentType`.
5. **Returned orders**: item fates (resellable / waste) are stored in `return_disposition`; the stock return/waste movement and the refund of a prepaid order are NOT posted (PosStockService is not exported from PosModule; refund belongs to POS refunds). `refund_required` and `refund_amount` are set for the cashier.
6. **wrong_address** marks the CRM address by prefixing `[NEEDS_VERIFICATION]` to its notes (no new column in CRM tables).
7. **Maps/tracking** (D2_MAP): not built. Distances use haversine (`distanceMeters`); trip stop order is nearest-neighbour. `DlvEventsService.events$` (exported with `DlvOrdersService`) emits `delivery.status.changed` / `platform.order.changed` for SSE tracking and KDS to subscribe.
8. Restaurant-collects platform orders produce a negative cycle net (money owed to the platform); paying it out is not built (allocations are receipts only).
9. No KDS ticket stop on platform cancel; subscribe to the events bus.
10. Statement import accepts CSV text only (no XLSX / PDF / API pull); original file is not stored (hash only).
11. Offline driver sync supported through `occurred_at` (clamped to now) and `sync_lag_seconds`; no push notification to drivers.
12. ORG items (FR-ORG-005..022) not started (optional).
