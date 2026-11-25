# Wave 6 - PRM free gifts + points effects, LOY promotion multiplier, CRM allergies, SAL statement mail/export + credit-note rounding

Migration `20261104150000_commerce_wave.ts` (tables `prm_points_grants`, `prm_gift_lines`, plus the EIN ones), seed `074` (EIN only; everything here reuses existing permissions). Type-checked with a strict tsc harness (stubs for Nest, accounting, tax and menu services); NOT run: build, lint, jest, any HTTP call, the migration on PostgreSQL, any POS flow end to end.

## 1. PRM free gift = a real order line (FR-PRM-010, audit A5)

Flow:
1. `PromotionsService.applyToOrder` reads the engine's suggested lines with reason `free_gift` (gift item NOT in the cart). It stores a **pending application** for that promotion when it is not already applied (so limits, budget, coupons, the 80 % alert and the reversal treat it like any promotion; `free_item_value` = menu price x quantity, `total_discount` 0) and returns `gift_wants[]`.
   A gift item that IS in the cart is still a 100 % line discount (`source:'promotion'`, as before).
2. `PosPromotionsService.sync` (runs in `recalcDiscounts`, order lock) calls `PosGiftsService.reconcile`: adds one `pos_order_lines` row per gift (unit price 0, `price_source='promotion_gift'`, note "Free gift - CODE", tax group of the item) + one `prm_gift_lines` row; updates the quantity or removes the line while it is still `pending` in the kitchen when the promotion stops applying; keeps a line already sent to the kitchen; never re-adds a gift the cashier removed (`declined`). The engine never sees gift lines (excluded in `PromotionsService.loadOrder` and in `sync`), so evaluation is stable.
3. **Stock**: nothing new - the line is a normal line, so sending it to the kitchen runs `PosStockService.consume` (recipe ingredients leave the sales warehouse, `pos_line_stock_movements.total_cost`), and it shows on the kitchen ticket.
4. **Invoice** (`PosPromotionsService.commit(..., finalizeGifts=true)` from `InvoicesService`, same transaction): `PosGiftsService.postFinal` books, per gift, `Dr promotion_expense (cost + tax) / Cr cogs_<class> (cost per ingredient class) / Cr vat_payable (tax)`: the stock cost leaves cost of sales for promotion expense (the inventory module already posted `Dr cogs / Cr inventory` when the line was sent). Skipped when the fiscal year is not configured (accounting off) or the cost and tax are 0 (item without recipe). `source_module='PRM'`, `source_event_id='gift:<row>:<seq>'` (idempotent).
5. **Tax policy** = `prm_settings.free_item_tax_policy`: `zero_rated_gift` no tax (default); `tax_on_cost` the item's output tax on the cost; `tax_on_full_price` on the menu price. Computed with the tax engine (preview) so inclusive/exclusive prices are handled. It is the tax the RESTAURANT owes on a free supply; the customer's bill stays unchanged.
6. **Reversal** (`PosPromotionsService.reverse`, called by cancel/void/full refund/merge/split/reopen): promotions reversed as before; a posted gift entry is reversed (`gift_rev:<row>:<seq>`, swapped lines) and the row goes back to `pending` with `post_seq+1`; an unsent gift line is removed (the next sync re-adds it if it still applies).

Decisions / gaps: gift posting is always `promotion_expense`; `prm_settings.free_item_accounting` still governs only in-cart items discounted 100 % (`discount_promotions`). A gift line is priced 0, so loyalty points and the e-invoice show it as a zero line. The cost comes from the stock issued, so a gift item without a recipe books no expense (value only in `free_item_value` of the application). `customer_choice` is still only a hint (`GET /promotions/evaluate` hints), not a selectable line. `cross_item` suggestions are NOT turned into lines (they are discounted add-ons, not free). Stock of a gift line is not returned by this code when an order is cancelled after the line was sent (same rule as any sent line). Partial refunds do not touch the gift.

## 2. LOY promotion points (FR-PRM-011)

* `applyToOrder` stores the engine's `points` in `prm_points_grants` (pending; committed with the applications at the bill freeze; reversed with them). `prm-points-grants.ts` exposes `promoPointsOfOrder()`.
* `EarnService.earnForInvoice` reads it: points = floor(net x rate x paid-share x **tier multiplier x promotion multiplier**) + promotion bonus points (bonus only when the bill earned points). Several multipliers: the highest wins; bonuses add. The transaction `meta` records `promo_multiplier`, `promo_bonus_points`, `promo_codes`; `EarnResult` has optional `promo_multiplier`, `promo_bonus_points`. Refund cancel is proportional on the earned total, unchanged.
* Gap: no daily cap for promotion points (the audit row asks for one); needs a PO decision on the number.

## 3. CRM allergies to POS and kitchen (FR-CRM-005)

* `crm/preferences/customer-allergies.ts` `allergiesOfCustomers(db, ids)` (worst severity first, anonymised customers excluded).
* `GET /pos/orders/:id` now returns `allergy_warnings: [{value, severity}]` (customer attached to the order, empty otherwise).
* `GET /pos/kitchen/tickets` items now carry `has_allergy_warning` and `allergy_warnings` (the order's customer id is not returned).
* Gap: the warning is the customer's free-text allergy list; matching against the allergens of the ordered menu items is not done (menu files are out of scope).

## 4. SAL statement e-mail, XLSX, credit-note rounding

* `SmtpStatementMailer` (new) replaces the log-only mailer as `SAL_STATEMENT_MAILER`: it calls the new `MailService.sendStatement` (branded layout, CSV or XLSX attached). Needs `SMTP_HOST/PORT/SECURE/USER/PASSWORD` and `MAIL_FROM`; without them the send is recorded as `failed` (`sal_statement_sends.status/error`, e.g. `Email service is not configured.`), never as `sent`. `POST sales/customers/:id/statement/send` accepts `format: 'csv'|'xlsx'`.
* `GET sales/customers/:id/statement/export?format=xlsx` (system-tools `buildXlsx`, `sendFile`); csv unchanged (now sent through `sendFile`; same content, same filename).
* **PDF is NOT done**: no PDF library in the project and the base PDF fonts cannot draw Arabic customer names. Needs a decision (add `pdfkit` + an embedded Arabic font, or render HTML server side).
* Credit-note rounding: partial credit amounts (subtotal, service charge, tax) are now rounded HALF_UP to the decimals of the invoice currency (`common/sal-currency.ts`: JOD/KWD/BHD/OMR/TND/LYD/IQD 3, JPY etc. 0, others 2) instead of 4 places; the credit that finishes a line/invoice still takes the remainder, so the credits add up exactly to the invoice. Example 7.000 JOD (6.0345 + 0.9655): half = 3.017 + 0.483 = **3.500** (was 3.0173 + 0.4828 = 3.5001). Applies to create and update of a draft credit note. Existing credit notes are not rewritten.

## Files

New: `promotions/prm-points-grants.ts`, `promotions/prm-gifts.types.ts`, `pos/orders/pos-gifts.service.ts`, `crm/preferences/customer-allergies.ts`, `sales/gateways/smtp-statement-mailer.ts`, `sales/common/sal-currency.ts` (+ spec), migration, seed.
Edited (additive, listed in `/tmp/orig_W6_EIV_PRM_LOY_CRM/EDITED_FILES.txt`): `promotions.service.ts`, `loyalty/points/earn.service.ts`, `pos/orders/pos-promotions.service.ts` (constructor gets `PosGiftsService`), `pos/orders/invoices.service.ts` (one argument), `pos/orders/orders.service.ts`, `pos/orders/kitchen.service.ts`, `pos/pos.module.ts` (provider), `sales/*` (statements, reports controller/dto, module, gateways, credit-notes), `mail/mail.service.ts` (+ `sendStatement`, optional attachments in the private `send`).
