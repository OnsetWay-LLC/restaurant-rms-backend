# RCP / X5 - receipts (72 mm) and special tax

## Files
NEW: src/modules/receipts/* (qr-code, receipt.types, receipt-money, receipt-labels, receipt-common,
receipt-html.renderer, pos/sal/pur-receipts.builder, receipts.service/controller/module, dto, receipts.spec),
src/modules/tax/special-tax.ts (+spec), migrations 20261111170000_x5_special_tax_columns and
20261111180000_x5_receipt_print, seed 107_x5_receipt_print_permissions (seed 108 unused).
EDITED (originals in /tmp/orig_X5): tax-engine.service/types/repository, pos orders.service/invoices.service/refunds.service,
sales invoices.service/invoices.types, credit-notes.service, einvoicing engine-lines.ts, app.module.ts (ReceiptsModule).

## Endpoints (all GET /receipts/..., query: paper=72mm|a4, lang=ar|en, format=html|pdf|json, autoprint, preview, download)
| Route | Permission |
|---|---|
| pos/invoices/:id, pos/refunds/:id | pos.invoice.view (+ pos.invoice.reprint when copy > 0) |
| sales/invoices/:id | sal.invoice.view |
| sales/credit-notes/:id | sal.credit_note.view |
| sales/receipt-vouchers/:id | sal.receipt_voucher.view |
| purchasing/requests|orders|goods-receipts|invoices|returns/:id | pur.request.view / pur.order.view / pur.receipt.view / pur.invoice.view / pur.return.view |
| GET/PUT settings | rcp.settings.view / rcp.settings.manage (tenant) |
Headers: X-Receipt-Engine, X-Receipt-Paper, X-Receipt-Copy. Branch scope is checked in the builders.

## Error codes
SPECIAL_TAX_EXCEEDS_PRICE (422, inclusive price below special tax); TAX_CONFIG_MISSING with special_tax_rate;
RECEIPT_SETTINGS_EMPTY; POS_INVOICE_NOT_FOUND, POS_REFUND_NOT_FOUND, SAL_INVOICE_NOT_FOUND, SAL_CREDIT_NOTE_NOT_FOUND,
SAL_VOUCHER_NOT_FOUND (404); PERMISSION_DENIED (403).

## Decisions
- Special tax reuses T2 config (tax_special_groups / dated rates / item tags). specific = per unit, ad_valorem = % of net.
- Sales tax base = net after discount + special tax (+ service charge when taxable). Line amounts 4 dp, order totals rounded once to 2 dp half-up.
- Exclusive: tax=(net+special)*r. Inclusive specific: net=gross/(1+r)-special. Inclusive ad valorem: net=gross/((1+r)(1+s)).
- Printed rows come from the stored snapshot / tax_calculation_log; the rounding row is the remainder, so rows add to the total.
- SAL header tax_amount stays all-in (sales tax + special); special_tax_amount is stored separately.
- Delivery, QR, kiosk and direct orders flow through POS orders/invoices, so they are covered.
- QR is an in-house encoder (no dependency); payload from EinvoiceService.viewFor.
- PDF: ChromiumCliEngine directly (page size from the HTML @page), fallback to HTML when no Chromium.
- Existing pos/invoices/:id/reprints left untouched; rcp_print_log is separate.
- Purchasing: no special tax or service charge. Tax chain exists (PurchaseTaxService). GRN prints tax from its stored rate with the same formula.

## Wiring notes for the lead / other agents
1. Special tax lands in vat_payable via the rounding plug (no mapping key). A separate account needs LOY.
2. Output tax ledger (accounting/tax-ledger) reads sales tax only: add special_tax_amount (pos_invoices.special_tax, pos_refund_lines, sal lines, credit-note lines) to base.
3. Tax return still estimates special sales; switch it to the stored figures.
4. ein-mapper must pass special_tax / special_tax_amount (engine-lines.ts already carries it).
5. refunds.service.ts was edited by P1 as well: merge by hand (grep "special").
6. Quotes / sales orders do not store special tax (computed at invoicing).

## Open questions
- Rounding on JOD stays at 2 dp; should totals round to 3 dp (fils)?
- X3 per-page footer is not applied to receipts.
- Debit-note printing is not built.

## Unverified
No real tsc / eslint / DB run. Checked: strict tsc over a stubbed copy, special-tax and receipts specs through a jest shim (16 pass), QR decoded with OpenCV for 124 payloads.
