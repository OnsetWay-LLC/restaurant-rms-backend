# X1_REMAINING notes (2026-11-10)

Migration `20261110110000_x1_remaining`, seed `098_x1_remaining_permissions`. No new npm packages. Nothing here was run with npm build/lint or against a live API (see "Limits").

## 1. POS table-hold warning
- Service: `PosGuardsService` (global via GlueCoreModule). Only reservations with status `booked` hold a table; a `seated` one never blocks.
- Settings (`PATCH /glue/settings`): `pos_table_hold_mode` = off | warn (default) | confirm | block; `pos_table_hold_minutes` 5..240 (default 30).
- `POST /pos/orders` with `table_id`: warn returns `table_hold` in the response; confirm needs `acknowledge_table_hold:true` (else 409 `POS_TABLE_RESERVED`); block needs the flag AND permission `pos.table_hold.override`.
- `reservation_id` (uuid, needs `table_id`, else 422 `POS_RESERVATION_NEEDS_TABLE`) seats the reservation and links `drc_reservations.pos_order_id`. Errors: `POS_RESERVATION_NOT_FOUND`, `POS_RESERVATION_NOT_ACTIVE`, `POS_RESERVATION_OTHER_TABLE`.
- `GET /pos/tables/floor` rows carry `reservation_hold`. QR session scan on an empty table returns `reserved_soon`, `reserved_from` (no guest data).
- Not applied to table merge or manual status change.

## 2. Posting rules and numbering
- New catalog event `trf.transfer` (fields: value; context: leg, cross_book, item_class). Used by `postTransferGroup` when one debit total equals one credit total; otherwise fixed lines.
- `RulePostingService.tryPostGroups` / `PostingRulesService.postByRuleGroups`: groups per book/branch. Payroll with several branches uses it. A fixed `account_id` of another book gives `POSTING_RULE_MULTI_BOOK_ACCOUNT` (falls back to fixed lines).
- `acc_journal` numbering: setting `journal_numbering_central` (default true). New numbers look like `JE-2026-000346`; the legacy path casts only `^JE-([0-9]+)$`, so mixed formats do not break. Turn off to return to `JE-000346`.
- Manual journal entries are cost-centre tagged when approved.

## 3. Production BR-PRD-02, names
See recipes/NOTES.md section 7. Permission `prd.pick.override`.

## 4. CRM
- `GET /crm/consent` (crm.consent.view, given to CASHIER).
- `GET /customers/:id/audit`, `GET /crm/audit` (crm.audit.view); filters + paging.
- `PATCH /customers/:id/preferences/:preferenceId` (crm.preference.manage).
- Blacklist: setting `crm_blacklist_mode` off | warn | block (default block). Block: attaching the customer to an order and paying with on_account, credit, cheque, wallet, loyalty_points gives 422 `POS_CUSTOMER_BLACKLISTED`; warn adds `customer_warning`. Override permission `pos.blacklist.override`.
- Wallet: stored 4 decimals, shown with currency decimals; `currency_decimals` in wallet get/list; 422 `CRM_WALLET_AMOUNT_PRECISION`.

## 5. Kiosk late card approval
See pos/qr/kiosk/NOTES.md "Late card approval".

## 6. Gaps from Q1/Q2/Z1/Z2
Fixed: Q2 wrong lineId before PIN; Z1 manual JE tagging, cash-vouchers unused property, journal numbering, transfer/multi-book rules, POS hook statement.
Not fixed: purchase-invoice expense lines (fixed lines only); Z2 Idempotency-Key crash gap; CHQ_BOUNCE_FX_PAYMENT; DLV inbound activation guard; recipes import template lacks name_<lang> columns; kiosk has no tips/loyalty/customer attach/receipt print; real card vendor adapter.

## Limits
Unverified at runtime: only a stub tsc check and a PG16 migration up/down/up test. Run `npm run build && npm run lint` first.
