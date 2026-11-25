# OUTPUT (sales) tax ledger and the sales side of the internal tax return

Date: 2026-11-01. Counterpart of the purchase `input-tax-ledger`. INTERNAL report, not an official filing.
The Projects tool was not available, so `ACC_TaxReturn_Contract_AR.md`, `Tax_Requirements_AR.md` etc. were NOT read; everything below comes from the code.

## Files

New, `src/modules/accounting/tax-ledger/`:
- `output-tax-ledger.types.ts` : report types.
- `output-tax-ledger.calc.ts` : PURE functions (classify, taxable base, grouping, rounding, reconciliation, figures for the return).
- `output-tax-ledger.calc.spec.ts` : jest specs of the above.
- `output-tax-ledger.csv.ts` : `buildCsv` (BOM written as `﻿`, CRLF, formula-safe) and the ledger CSV.
- `output-tax-ledger.repository.ts` : one UNION ALL query (5 document kinds) + GL-by-source query.
- `output-tax-ledger.service.ts`, `output-tax-ledger.controller.ts`, `dto/output-tax-ledger-query.dto.ts`.

New in `tax-returns/`: `tax-return-csv.ts` (export of a return).

Edited (additive only): `accounting.module.ts` (3 providers/controller), `tax-returns/tax-return.types.ts` (`OutputLedgerFigures`, optional `ReturnBox.rates`, optional `CalculatorInput.output_ledger`, optional `CalculatedReturn.output_ledger`), `tax-return-calculator.ts` (sales section + `outputLedgerWarnings`), `tax-returns.service.ts` (`compute` feeds the ledger, `exportCsv`), `tax-returns.controller.ts` (export route), `dto/tax-return.dto.ts` (`ExportTaxReturnQueryDto`), `tax-return-calculator.spec.ts` (new describe).
No migration. No new permission (seed 067 NOT needed): `acc.trial-balance.view` is reused, exactly like the tax return.

## Endpoints

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/api/v1/accounting/tax-ledger/output` | `acc.trial-balance.view` | query `from,to` (required), `branch_id`, `book_branch_id` (default mother's book), `format=json\|csv`, `page`, `page_size` (default 100, max 500; CSV never paged) |
| GET | `/api/v1/accounting/tax-returns/:id/export?format=csv` | `acc.trial-balance.view` | boxes + sources + rates + ledger totals + warnings |

Book scope is checked by `BookAccessService.assertRead` (same as the other reports). `to` is clamped to today like every report.
Errors: 422 `INVALID_DATE_RANGE`; 403 `SCOPE_OUT_OF_BOUNDS`; 404 `TAX_RETURN_NOT_FOUND` (export).

## What is in the ledger

A document is listed when its journal entry is in the book (`acc_journal_entries.book_branch_id`), posted/reversed, and dated in the period. The entry date is used (not the document date) so report and GL agree on the period.

| Type | Source | Tax figures | Sign |
|---|---|---|---|
| `pos_invoice` | `pos_invoices.snapshot.lines[].tax` (frozen at payment; there is no pos_invoice_lines table) | tax_group_code, tax_treatment, rate, net_amount, service_charge_amount, sales_tax_amount, exempted_tax_amount | + |
| `pos_refund` | `pos_refund_lines` (net, tax, service) + group/rate/treatment looked up in the refunded invoice snapshot by `order_line_id` | | - |
| `sal_invoice` | `sal_invoice_lines` posted or later reversed; treatment from `tax_groups` | line_subtotal, line_service_amount, line_tax_amount, tax_rate | + |
| `sal_credit_note` | `sal_credit_note_lines` -> `sal_invoice_lines` for group/rate | | - |
| `sal_void` | same lines of a `reversed` SAL invoice, dated by the REVERSAL entry (`reverses_entry_id`) | | - |

Delivery platforms: no module posts a sale with tax outside POS/SAL (`delivery-accounts` only maps accounts); platform orders are POS orders (`order_type=delivery`) and are therefore already included. If a future module posts VAT on `vat_payable` it will show up as `other_gl_movements` until it is added to the UNION.

Classification (`effectiveTreatment`): `exempt` / `zero_rated` follow the group; a `standard` line whose tax was waived by an invoice exemption decision (POS `exempted_tax_amount>0`, SAL `tax_exemption_id` set with tax 0) and a `standard` group at 0% with 0 tax count as `zero_rated`; no group -> `unknown` (excluded from boxes, blocks approval). An all-zero line without group is ignored.
Taxable base: the net, plus the service charge when the tax was clearly charged on it (the tax engine does it when `service_charge_taxable`; the document does not say, so the base that explains the tax is used - `taxableBase`).

Summary rows: by effective treatment, tax group and rate with `taxable_base`, `zero_rated_amount`, `exempt_amount`, `unknown_amount`, `tax_amount`, `net_amount`. Plus `by_rate` (all groups together), `totals`, `by_document_type`, per-document drill-down (`documents.items[].lines[]`).

## Reconciliation block

- `ledger_report_tax` = sum of document line tax.
- `gl_output_vat` = `FinancialStatementsService.getTaxReturn().output_vat.net` (credit - debit on the `vat_payable` accounts, cash-voucher payments and the closing entry excluded) - the same figure the tax return uses.
- `difference` = gl - report = `documents_rounding` + `other_gl_movements`.
  - `documents_rounding` = sum over documents of (output VAT of the document's own entry - its line tax). POS posts the bill rounding to `vat_payable`, so a few fils per bill is normal.
  - `other_gl_movements` = GL output VAT not belonging to any listed document (manual entries, a module not covered, a POS refund without refund lines...). `gl_by_source` lists the movements per `source_module/entry_type` to find them.
- `status`: `reconciled` when `|other_gl_movements| <= 0.001` and every document has its entry; `differences` otherwise; `accounts_not_mapped` when no output VAT account is mapped.
- `gl_net_sales` vs `ledger_report_net`: informational only (the GL net sales also include sales not taxed here and exclude service charge in a different way).

## Tax return integration (JO_GST)

- Boxes `6.16 / 6.10 / 6.4 / 6.x` are computed from the documents by the rate each carries; `source: "documents"`; the warning `SALES_BY_RATE_FROM_LEDGER` marks it. A box lists its real rates in `rates[]` (so 6.x shows 2%, 5%...).
- The four COLUMNS are the official form's columns (16/10/4/other) and stay in the calculator (`bucketOf`, as for purchases); the RATES are never assumed: whatever rate the documents carry goes to its column or to `x`. `SALES_RATE_NOT_CONFIGURED` warns when a rate is not a configured standard rate of the owner at the end of the period; `SALES_OTHER_RATES_IN_COLUMN_X` lists the rates in x.
- Box 7 (zero-rated + exempted-by-decision) and box 10 (exempt) are filled from the documents (`source: "documents"`) instead of `needs_input`. Boxes 8 (exports), 9 (non-taxable), 11 stay manual (nothing in the system tells exports from other zero-rated sales: `ZERO_RATED_MAY_INCLUDE_EXPORTS` reminds the accountant; to split, type both 7 and 8).
- Manual override stays: typing any of `6.16/6.10/6.4/6.x` switches the whole split to manual (as before); typing 7 or 10 overrides that box.
- If the ledger finds no document but the GL has sales/tax: old behaviour (implied from the ledger totals) + `OUTPUT_LEDGER_EMPTY`.
- Always (when documents exist): `OUTPUT_VAT_RECONCILIATION` (info); `OUTPUT_TAX_LEDGER_DIFFERS_FROM_GL` when status is `differences` (warning only, does not block); `SALES_LINES_WITHOUT_TAX_GROUP` and `SALES_TAX_ON_NON_TAXABLE_LINES` (the first sets `complete=false`).
- `computed.output_ledger` (additive) carries the figures and is part of the approved snapshot of NEW approvals. Old snapshots lack it (the export then has no OUTPUT_LEDGER rows).
- JO_SPECIAL: unchanged (no special-tax goods in the system).
- Box 6 tax is the sum of the documents' tax, so it can differ from the GL by the rounding; the difference is shown, not forced into the box.

## CSV of a return

`HEADER` (form, period, status, complete, net_payable, hash...), `BOX` (key, label, value, value_source, tax, tax_source, note), `BOX_RATE`, `OUTPUT_LEDGER` (rates, zero-rated, exempt, unknown, tax vs GL, difference, status), `WARNING`. Drafts are recalculated at export; approved returns export their snapshot.

## Known gaps / risks

- Nothing could be compiled or linted here (no npm). Verified: the pure files + calculator + CSV compile under `tsc --strict`; the jest specs (new + old) pass in a tiny shim runner with a stand-in Decimal (not real jest/decimal.js); the SQL ran on a real PostgreSQL 16 against stub tables (columns taken from the migrations) with POS invoice/refund, SAL invoice/void/credit note and a manual GL entry. NOT verified: Nest wiring, DTO validation, service/controller types, ESLint, real data.
- One row per document line is fetched and grouped in memory: fine for a month of one restaurant; for very large volumes request shorter periods.
- A POS refund without `pos_refund_lines` rows is invisible to the ledger (appears in `other_gl_movements`).
- `taxableBase` infers whether service charge was taxed; ambiguous only when tax is equal under both hypotheses.
- Rates: forms boxes 7-11 numbering still has to be compared with the portal (existing caveat).
- `sal_void` and the original invoice are both listed (the GL does the same); the void is dated by its reversal entry.
