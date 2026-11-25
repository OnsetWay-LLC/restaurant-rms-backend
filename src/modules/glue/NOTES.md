# Z1_GLUE - cross-module wiring (notes)

Migration `20261109210000_glue_wiring` (verified on PG16, down() reverses it). Seed `095_glue_permissions` (`glue.settings.view` / `glue.settings.manage`).
Status: code was type-checked with a stub harness only (no semantic errors in touched files); `npm run build` / `npm run lint` / API tests still to run by the main session.

## The 7 items and their switches (table `glue_settings`, id = 1; API `/glue/settings`)
| # | Item | Switch (default) | Behaviour |
|---|------|------------------|-----------|
| 1 | Central document numbering | `numbering_central` (on) | SAL / INV / TRF / PUR numbers come from DocumentNumberingService; 16 doc types flagged `wired`. Legacy counters are raised by every central number, so switching off continues without clashes. |
| 2 | Posting rules in flows | `posting_rules_enabled` (OFF) | Events tried before the fixed mapping keys: `sal.invoice`, `pur.invoice`, `hr.payroll`, `cash_voucher.payment/receipt`. No matching rule = fixed lines (unchanged). |
| 3 | Cost-centre tagging | `auto_cost_center_tagging` (on), `branch_cost_center_fallback` (off) | PostingService tags lines with the account default centre; optional branch default (`glue_branch_cost_centers`) for revenue/expense lines. |
| 4 | Cost-centre sync N6 <-> N7 | `cost_center_sync` (on) | Triggers keep `org_cost_centers` and `acc_cost_centers` equal (same id). `POST /glue/cost-centers/resync` repairs drift. |
| 5 | Platform ratings -> RTG | `rating_sink_enabled` (on) | `RtgPlatformRatingSink` + `PlatRatingSyncJob` (30 s then every 5 min; `DLV_JOBS_DISABLED` stops it). |
| 6 | Activation guard | `org_settings.enforce_activation` (existing) | `ActivationGuardService.assert` on POS order, SAL/PUR/INV/TRF docs, payroll, manual JE, DRC checkout/reservation. 403 `MODULE_NOT_ACTIVE` only when enforcement is on. |
| 7a | Unpaid online orders | `drc_unpaid_auto_cancel` (on), `drc_unpaid_timeout_minutes` (30) | `DrcUnpaidOrdersService`, 60 s timer (`DRC_JOBS_DISABLED` stops it). Orders with a live intent (processing/authorized/succeeded) are skipped. |
| 7b | Reservation <-> table | `drc_reservation_settings.table_binding` (on), `table_buffer_minutes` (0), `no_show_grace_minutes` (20) | Best-fit table at booking, floor view, assign/release/seat/no-show/complete, auto-assign, no-show job. |

## Endpoints (prefix /api/v1)
`/glue`: GET/PATCH settings, GET status, GET module-codes, POST cost-centers/resync, GET/PUT/DELETE branch-cost-centers[/:branch_id].
`/direct` (`drc.reservation.manage`): GET reservations/floor, POST reservations/actions/auto-assign, POST|DELETE reservations/:id/table, POST reservations/:id/seat|no-show|complete. POST orders/actions/expire-unpaid (`drc.order.manage`, needs all-branches scope).
Existing: `PUT /direct/reservation-settings` accepts the 3 new fields; `GET /direct/reservations` returns `table_id`, `table_code`; availability slots return `tables_left`; DRC order detail returns `payment_expires_at`.

## Error codes
`MODULE_NOT_ACTIVE` (403), `DRC_NO_TABLE_AVAILABLE` (409), `DRC_TABLE_BUSY`, `DRC_TABLE_OCCUPIED`, `DRC_TABLE_TOO_SMALL`, `DRC_TABLE_UNAVAILABLE`, `DRC_TABLE_NOT_FOUND`, `DRC_TABLE_REQUIRED`, `COST_CENTER_NOT_FOUND`, `BRANCH_NOT_FOUND`, `ALL_BRANCHES_SCOPE_REQUIRED` (403). N6 delete of a centre used in the ledger: existing `COST_CENTER_IN_USE`.

## Files
New: see `/tmp/orig_Z1/NEW_FILES.txt`; edited (originals in `/tmp/orig_Z1/`): `EDITED_FILES.txt`.
`GlueCoreModule` is @Global and DB-only (settings, numbering glue, activation guard) to avoid DI cycles; `RulePostingService` and `PostingDimensionsHook` live in AccountingModule.

## Hooks placed in other agents' areas (minimal, please keep when merging)
- `pos/orders/orders.service.ts` create(): one POS activation-guard call after assertBranchInScope.
- `accounting/journal-entries/posting.service.ts`: `PostingDimensionsHook.afterEntryInserted` after insertLines (also touches finance agent's area; no behaviour change when tagging is off).
- `accounting/journal-entries/journal-entries.service.ts`: ACC guard in createEntry.
- `accounting/cash-vouchers/cash-vouchers.service.ts`, `posting-rules.service.ts` (catalog + overrides).
- `src/app.module.ts`: `GlueCoreModule`, `GlueModule` (2 import lines + 2 array lines).
- `direct-channels.module.ts`: the 2 services + `DrcGlueController`.
No change under `pos/qr`, recipes, banking, cheques or period close.

## Behaviour changes to flag to the frontend
- Number formats of SAL/INV/TRF/PUR documents follow the central numbering settings when `numbering_central` is on (default). Inventory voucher types with their own `number_prefix` keep the legacy number. SAL voucher types RECEIPT/REFUND use the central receipt number (their own prefix is bypassed).
- Availability `available` now also requires a free table; new bookings fail with 409 `DRC_NO_TABLE_AVAILABLE` when no table fits.
- Bookings still `booked` after start + grace become `no_show`.

## Known gaps and limits
- Rule posting: X1_REMAINING closed the payroll (several branches), stock transfer (`trf.transfer`, incl. two books) and multi-book gaps - see `NOTES_X1.md`. Still open: purchase invoices only goods-only (their expense lines are chosen per line by the invoice, a rule cannot know them).
- X1_REMAINING: manual journal entries are tagged when approved/posted; `acc_journal` numbering is wired (`journal_numbering_central`); the POS table-hold warning is wired (`pos_table_hold_mode`). Still open: DLV inbound is not activation-guarded (it has no module code in the guard).
- Pre-existing, not mine: `cash-vouchers.service.ts` has an unused `fiscalService` property (lint/noUnusedLocals in strict harness).
