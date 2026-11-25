# P2 - accounting / tax / delivery / sales / purchasing / inventory fixes (2026-11-11)

Source: E2E results D1, H1, C1, B1. Nothing could be compiled/linted/run here (no npm): only a syntax parse (`tsc` TS1xxx errors = none) and careful review. Migration `20261111110000_p2_accounting_sales_purchasing_fixes.ts`, seed `102_p2_reservation_override_permission.ts`. Originals of every edited file: `/tmp/orig_P2/` (lists EDITED_FILES.txt / NEW_FILES.txt).

## What changed (by brief item)

| # | Fix | Files |
|---|---|---|
| 1 | Delivery-platform orders (`dlv_platform_orders` with a `revenue_je_id`) are a 6th UNION branch of the output tax ledger (`document_type = dlv_platform_order`, party = provider name, net = items_total - tax_total, rate implied by tax/net, tax group = group of the `delivery` tax channel, else treatment `standard` with implied rate). Therefore ledger, GL reconciliation, JO_GST boxes and tax-filing reconciliation include them. | `accounting/tax-ledger/output-tax-ledger.repository.ts`, `.types.ts` |
| 2 | COD `delivered` 500: `onConflict(raw('(order_id, movement_type) WHERE order_id IS NOT NULL'))`. Other `onConflict` in `delivery/**` checked against their indexes: all full unique/PK, ok (`dlvp_outbound_queue.onConflict()` has no target, ok). | `delivery/ops/dlv-orders.service.ts` |
| 3 | Superseded return reads the stored snapshot (so `get`, `/output` pdf/csv/xlsx, `diff`, chain use approved numbers). | `accounting/tax-returns/tax-returns.service.ts` (`detail()`) |
| 4 | Depreciation run (and dry run, and `dueBranches`) also takes `disposal_pending` assets for planned rows dated before the month of the pending disposal; so `FA_UNPOSTED_DEPRECIATION` can be cleared without cancelling the disposal. Assets stay `disposal_pending`. | `accounting/fixed-assets/fixed-assets.repository.ts` |
| 5 | `AMOUNT_OUT_OF_RANGE` (422): `MAX_MONEY_AMOUNT = 999999999999.9999` in new `src/common/validation/money-limit.ts`. Applied in: journal line validation (`PostingService.toAmount` -> covers JE create/update/post and every module posting) + entry total <= 99,999,999,999,999.9999; cash vouchers (`prepare`); `parseAmount` (fixed assets cost/salvage/proceeds/adjust-cost, other N7 users); sales receipt/payment vouchers (`s4Limited`). Safety net: the global filter now maps PostgreSQL 22003 (numeric overflow) to 422 AMOUNT_OUT_OF_RANGE instead of 500. DTO regexes were NOT changed (they answer 400 for > 14 digits as before). | `common/validation/money-limit.ts`(new), `journal-entries/posting.service.ts`, `n7/n7.common.ts`, `cash-vouchers/cash-vouchers.service.ts`, `sales/common/sal-money.ts`, `sales/vouchers/*-vouchers.service.ts`, `banking/common/bnk-locked-range.filter.ts` |
| 6 | `sal_documents.tax_channel` (new nullable column): stored by create/update (the resolved channel), copied quote->order->delivery note, and passed to the invoice draft (`taxChannel`). Documents created BEFORE this migration have NULL and still fall back to the settings channel (old behaviour). | migration, `sales/documents/documents.service.ts` |
| 7a | Posted MANUAL debit notes are in `purchasing/reports/input-tax-ledger` (`document_type = debit_note`, negative net/tax). Debit notes of returns are not added (the return is already there). | `purchasing/reports/purchase-reports.service.ts` |
| 7b | Goods invoice lines honour `unit_price` when sent (default stays the receipt cost). Price variance posts to `inventory_adjustment` (existing code) and is checked by the tolerance rules. | `purchasing/invoices/purchase-invoices.service.ts` |
| 7c | `PATCH /purchasing/invoices/:id` works with header fields only (`lines` is now `@IsOptional`). `INVOICE_BLOCKED` also returns `declared_total_diff`. | `invoices/dto/update-purchase-invoice.dto.ts`, service |
| 7d | Goods receipt date in the future -> 422 `RECEIPT_DATE_IN_FUTURE` on create, update and post. Setting `allow_future_receipt_date` (PATCH purchasing settings, default false). "Today" = restaurant time zone. | settings service/dto, `receipts/goods-receipts.service.ts`, migration |
| 7e | Statement matching: a voucher allocated to several invoices is one payment candidate (sum, listed before single allocations). | `statements/supplier-statements.service.ts` |
| 7f | Reversed invoice: `balance` = 0 (payment_status unchanged: `unpaid`). | `invoices/purchase-invoices.repository.ts` |
| 7g | Reversing a receipt dismisses its draft return suggestion; confirming a suggestion of a non-posted receipt -> 422 `RETURN_SUGGESTION_RECEIPT_NOT_POSTED`. | `return-suggestions/return-suggestions.service.ts`, receipts service |
| 7h | NEW `POST /purchasing/returns/:id/actions/reverse` `{reason}` (permission `pur.return.post`): linked and unlinked posted returns; stock back (internal reversal), VAT entry reversed, `qty_returned` released, applied credits removed (`credited_amount` back), the return's debit note cancelled, status `reversed` (new status; migration extends the check). | `returns/supplier-returns-reverse.service.ts`(new), controller, module, types |
| 8 | Voucher issue (`direction = out`) cannot take on-hand below reserved (active reservations + open transfer reservations): 409 `INSUFFICIENT_AVAILABLE_STOCK` with `available_qty/requested_qty/reserved_qty/line_no`, unless the user has `inv.reservation.override` (seed 102: OWNER, GENERAL_MANAGER, INVENTORY_MANAGER). Check runs after each line's movement inside the posting transaction (rollback). POS and transfers are NOT covered. | `inventory/vouchers/vouchers.service.ts`, seed 102 |

## New / changed endpoints
- `POST /api/v1/purchasing/returns/:id/actions/reverse` (new, `pur.return.post`).
- Additive fields: input-tax-ledger rows `document_type=debit_note`; output tax ledger rows `dlv_platform_order`; `sal_documents.tax_channel` (documents responses return it because rows are `*`); purchasing settings `allow_future_receipt_date`; 409 `INVOICE_BLOCKED.declared_total_diff`.
- New error codes: `AMOUNT_OUT_OF_RANGE`, `RECEIPT_DATE_IN_FUTURE`, `RETURN_SUGGESTION_RECEIPT_NOT_POSTED`, `RETURN_NOT_POSTED`; `INSUFFICIENT_AVAILABLE_STOCK` now also from vouchers.
- Behaviour changes: see contract `contracts/P2_Frontend_Contract_AR.md` (BREAKING list at the top).

## Wiring for the lead
Nothing needed beyond running the migration + seed 102 (`purchasing.module.ts` already edited: one provider). `bnk-locked-range.filter.ts` is registered globally by BankingModule, so the 22003 mapping applies everywhere.

## Known gaps / decisions
- Delivery-platform ledger rows have no refund/void branch: the platform module does not reverse the revenue JE after delivery (post-delivery cancel = dispute record only). If that is added later, add a negative branch.
- `tax_rate` of platform rows is implied (tax/net, 2 decimals); platform orders carry only a tax total, no per-line groups.
- Item 5: only the 422 paths listed above; other modules' DTO regexes (14 integer digits) still pass 1e13..1e14 amounts to the database (no overflow; only > 1e14 reaches PG 22003 -> 422 via the filter).
- Debit notes were added to the PURCHASING input-tax-ledger report only. The accounting tax-return input review (`acc_tax_input_reviews`, `tax-returns.repository.ts`) still lists invoices/returns/customs only, so a manual debit note still does not reduce the return's input tax (needs a new review document type + migration of the check) - not done.
- Foreign-currency invoices: a goods-line `unit_price` is taken as book currency (goods lines are not converted).
- Reservation check covers voucher issue only.
- Existing sales documents have `tax_channel = NULL` (their invoices keep the old fallback).
- Idempotency-key payload mismatch, inventory reversal JE link, recurring `next_run_on`, other Low items from B1/C1/D1 were not in the P2 brief and are untouched (BUG-5..BUG-12 of D1 except those above).
- Not verified at runtime: everything. Highest-risk spots: raw SQL of the new UNION branch (column order = 17 columns, same as the others) and the new `fixed-assets` WHERE; `JournalEntriesService.reverseEntry` DTO shape in the return reversal; `trx.raw` inside `onConflict`.
