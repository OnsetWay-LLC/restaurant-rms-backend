# SAL — corporate customers, credit sales, documents and vouchers

Status: written without being able to run `npm run build`, `npm run lint` or any API call.
Nothing in this module has been compiled, linted or executed. The lead must run build + lint
and the live tests in `/mnt/user-data/outputs/briefs/SAL_TESTPLAN.md` before trusting it.
(Only a syntax-level `tsc` parse of every file was done: no TS1xxx syntax errors.)

Files: migration `src/database/migrations/20261102120000_create_sales.ts`, seed
`src/database/seeds/061_sales_permissions.ts`, module `src/modules/sales/` (`sales.module.ts`).
87 endpoints, 47 permissions (`owner_module = 'SAL'`), 25 `sal_*` tables.

## 1. Wiring the lead must do

1. `app.module.ts`: import `SalesModule` from `./modules/sales/sales.module`.
2. POS house account (POS file, not touched by me). In `pos/orders/payments.service.ts`, in the
   on-account branch (around line 273) BEFORE `credit.limitOf(...)`:

   ```ts
   const house = await this.houseAccount.checkOnAccountSale(trx, {
     crm_customer_id: order.customer_id,
     amount: payment.amount,
     branch_id: order.branch_id,
     // override: { userId, reason }  only when a POS approver holds sal.credit_hold.override
   });
   if (!house.handled) { /* existing pos_credit_limits check */ }
   ```
   `SalHouseAccountService` is exported by `SalesModule` (POS module must import `SalesModule`;
   SalesModule does not import POS, so there is no cycle). It throws 409 `CREDIT_LIMIT_EXCEEDED`
   (or `SAL_CUSTOMER_BLACKLISTED / _ON_HOLD / _INACTIVE`) exactly like a SAL sale.
   Settlement of the POS part stays on the existing cash vouchers (`party_type 'customer'`).
3. Run migration then `061_sales_permissions` seed (throws if a role code is missing).
4. Accounting key request (LOY owns `accounting.constants`): add `bad_debt_expense` to
   `MAPPING_KEYS` and map it. Until then write-off falls back to `returns_after_shift`
   (see `SalInvoicesService.badDebtKey`). No other new keys are needed.
5. Optional: real providers. Replace `useClass` in `sales.module.ts` for
   `SAL_EINVOICE_GATEWAY` (JoFotara/ZATCA), `SAL_CTR_GATEWAY`, `SAL_STATEMENT_MAILER`.

## 2. Design decisions

* CRM = individuals (`crm_customers`), SAL = corporate (`sal_customers`). Optional link
  `linked_crm_customer_id` (+ back-link `crm_customers.sal_customer_id`). House account =
  `house_account_enabled` on the linked SAL customer (CRM decision C7).
* One credit limit per customer across branches. Exposure = SAL outstanding + invoices
  pending_approval/approved + POS on-account balance of the linked CRM customer. Outstanding =
  open posted invoices - unallocated AR receipts - unapplied credit notes + unlinked AR
  payment vouchers. Only documents in the customer's own currency count.
* Money: strings with 4 decimals; tax only through `TaxEngineService.compute` (channel from
  `sal_settings.tax_channel`, per-document override). Invoice subtotal = sum of line `net_amount`,
  tax = grand - subtotal - service charge (the 2-decimal bill rounding goes with tax, as in POS).
* Invoice flow: draft -> (pending_approval) -> approved -> posted; cancelled; reversed (void). A
  posted invoice is never edited. Post recomputes tax (non-preview), runs the credit check,
  posts `Dr accounts_receivable / Cr <revenue key> / Cr service_charge / Cr vat_payable`.
  `paid_amount`, `credited_amount`, `collection_status` are written ONLY by
  `InvoiceBalanceService.refresh` (recomputed from live allocation / credit-note application rows).
* Receipts: `Dr <tender key> / Cr <voucher type counter key>` (AR, customer_deposits, or
  discount_promotions). Cheque receipts go to `cheques_under_collection` and run the lifecycle
  received -> pending_deposit -> deposited -> cleared | bounced -> replaced | written_off
  (clear: Dr cash_main / Cr cheques_under_collection; bounce: Dr AR / Cr cheques_under_collection,
  receipt becomes `reversed`, allocations are voided). Only AR-type receipts can be allocated.
* Credit notes: against a posted invoice, quantities capped cumulatively per invoice line,
  pro-rata amounts, the credit note that closes the invoice absorbs header rounding. Post =
  `Dr revenue / Dr service_charge / Dr vat_payable / Cr AR`, reduces the invoice by what it still
  owes; excess is customer credit: move it with `/apply` or pay it back with a payment voucher
  (`credit_note_id`).
* Payment vouchers (refund / deposit refund / compensation): over the type's
  `auto_approve_max_amount`, `/post` moves the voucher to `pending_approval` (200, not an error);
  a different user with `sal.payment_voucher.approve` approves; then `/post` again.
* Voids (invoice, receipt, payment): need `approved_by` = another user holding the matching
  `*.void_approve` permission, plus the caller needs `acc.journal-entry.void` (the reversal runs
  through `JournalEntriesService.reverseEntry`, same as PUR). A reversal voucher row is created.
* Numbering: gapless counter table `sal_number_sequences`, locked by upsert inside the document
  transaction. Format `PREFIX-YYYY-000001` (`PREFIX-000001` for 'never').
* Idempotency: the `Idempotency-Key` header (8-100 chars) is REQUIRED on invoice post, receipt
  post, payment post, credit-note post/apply, allocations, create-invoice-from-document,
  contract generate-invoice (400 if missing).
* Documents (quote/order/delivery note) are an extension beyond the SRS. They carry previewed tax
  but post nothing and move no stock. Conversion: quote -> order -> delivery note -> invoice;
  `delivered_qty` and `invoiced_qty` are derived (invoiced_qty is recomputed from non-cancelled
  invoices). Quotes expire by job.
* Contracts: CTR state read through `CtrContractGateway`. While no CTR table exists the state is
  `unknown` and the accountant must pass `ctr_verified: true`. Monthly job creates DRAFT invoices.
* Alerts: SAL has its own `sal_alerts` (overdue, promise-to-pay, credit warning, blocked contract
  billing). The notification module rejects unknown types, so no types were added there.
* Jobs (plain `setInterval`, 15 min tick, once per day): refresh invoice statuses, overdue alerts,
  promise reminders, contract billing, quote and price-agreement expiry, idempotency prune.
  Run on demand: `POST /sales/settings/run-daily-jobs`.

## 3. Endpoints (87)

All under `JwtAuthGuard + PermissionGuard`, `@RequirePermission(code, {scope:'any'})`, data scope by
branch on branch-owned documents. Lists return `{items,total,page,limit}` + `X-Total-Count` /
`X-Page-Count`.

| Method | Path | Permission |
|---|---|---|
| GET | `/api/v1/sales/payment-allocations` | `sal.payment_allocation.view` |
| POST | `/api/v1/sales/payment-allocations` | `sal.payment_allocation.manage` |
| POST | `/api/v1/sales/payment-allocations/auto-match` | `sal.payment_allocation.manage` |
| DELETE | `/api/v1/sales/payment-allocations/:id` | `sal.payment_allocation.manage` |
| GET | `/api/v1/sales/alerts` | `sal.alert.view` |
| POST | `/api/v1/sales/alerts/:id/resolve` | `sal.collection.manage` |
| GET | `/api/v1/sales/settings` | `sal.settings.view` |
| PATCH | `/api/v1/sales/settings` | `sal.settings.configure` |
| POST | `/api/v1/sales/settings/run-daily-jobs` | `sal.settings.configure` |
| GET | `/api/v1/sales/contracts` | `sal.contract.view` |
| GET | `/api/v1/sales/contracts/:id` | `sal.contract.view` |
| POST | `/api/v1/sales/contracts` | `sal.contract.create` |
| POST | `/api/v1/sales/contracts/:id/complete` | `sal.contract.create` |
| POST | `/api/v1/sales/contracts/:id/cancel` | `sal.contract.create` |
| POST | `/api/v1/sales/contracts/:id/actions/generate-invoice` | `sal.invoice.create` |
| POST | `/api/v1/sales/contracts/:id/milestone-events` | `sal.invoice.create` |
| GET | `/api/v1/sales/credit-notes` | `sal.credit_note.view` |
| GET | `/api/v1/sales/credit-notes/:id` | `sal.credit_note.view` |
| POST | `/api/v1/sales/credit-notes` | `sal.credit_note.create` |
| POST | `/api/v1/sales/credit-notes/:id/cancel` | `sal.credit_note.create` |
| POST | `/api/v1/sales/credit-notes/:id/post` | `sal.credit_note.approve` |
| POST | `/api/v1/sales/credit-notes/:id/apply` | `sal.credit_note.approve` |
| GET | `/api/v1/sales/customers` | `sal.customer.view` |
| POST | `/api/v1/sales/customers` | `sal.customer.create` |
| GET | `/api/v1/sales/customers/:id` | `sal.customer.view` |
| PATCH | `/api/v1/sales/customers/:id` | `sal.customer.update` |
| GET | `/api/v1/sales/customers/:id/contacts` | `sal.customer.view` |
| POST | `/api/v1/sales/customers/:id/contacts` | `sal.customer.update` |
| PATCH | `/api/v1/sales/customers/:id/contacts/:contactId` | `sal.customer.update` |
| DELETE | `/api/v1/sales/customers/:id/contacts/:contactId` | `sal.customer.update` |
| GET | `/api/v1/sales/customers/:id/credit-status` | `sal.customer.view` |
| PATCH | `/api/v1/sales/customers/:id/credit-limit` | `sal.credit_limit.manage` |
| GET | `/api/v1/sales/customers/:id/credit-holds` | `sal.customer.view` |
| POST | `/api/v1/sales/customers/:id/credit-holds/override` | `sal.credit_hold.override` |
| GET | `/api/v1/sales/documents` | `sal.document.view` |
| GET | `/api/v1/sales/documents/:id` | `sal.document.view` |
| POST | `/api/v1/sales/documents` | `sal.document.manage` |
| PATCH | `/api/v1/sales/documents/:id` | `sal.document.manage` |
| POST | `/api/v1/sales/documents/:id/send` | `sal.document.manage` |
| POST | `/api/v1/sales/documents/:id/accept` | `sal.document.manage` |
| POST | `/api/v1/sales/documents/:id/reject` | `sal.document.manage` |
| POST | `/api/v1/sales/documents/:id/confirm` | `sal.document.manage` |
| POST | `/api/v1/sales/documents/:id/cancel` | `sal.document.manage` |
| POST | `/api/v1/sales/documents/:id/convert-to-order` | `sal.document.manage` |
| POST | `/api/v1/sales/documents/:id/create-delivery-note` | `sal.document.manage` |
| POST | `/api/v1/sales/documents/:id/create-invoice` | `sal.invoice.create` |
| GET | `/api/v1/sales/invoices` | `sal.invoice.view` |
| POST | `/api/v1/sales/invoices` | `sal.invoice.create` |
| GET | `/api/v1/sales/invoices/overdue` | `sal.collection.manage` |
| GET | `/api/v1/sales/invoices/:id` | `sal.invoice.view` |
| PATCH | `/api/v1/sales/invoices/:id` | `sal.invoice.create` |
| POST | `/api/v1/sales/invoices/:id/actions/submit` | `sal.invoice.create` |
| POST | `/api/v1/sales/invoices/:id/actions/approve` | `sal.invoice.approve` |
| POST | `/api/v1/sales/invoices/:id/actions/post` | `sal.invoice.post` |
| POST | `/api/v1/sales/invoices/:id/actions/cancel` | `sal.invoice.cancel` |
| POST | `/api/v1/sales/invoices/:id/actions/void` | `sal.invoice.void` |
| POST | `/api/v1/sales/invoices/:id/actions/write-off` | `sal.invoice.write_off` |
| GET | `/api/v1/sales/invoices/:id/collection-activities` | `sal.collection.manage` |
| POST | `/api/v1/sales/invoices/:id/collection-activities` | `sal.collection.manage` |
| POST | `/api/v1/sales/price-agreements` | `sal.price_agreement.manage` |
| GET | `/api/v1/sales/price-agreements` | `sal.price_agreement.view` |
| GET | `/api/v1/sales/price-agreements/resolve` | `sal.price_agreement.view` |
| GET | `/api/v1/sales/customers/:id/price-agreements` | `sal.price_agreement.view` |
| POST | `/api/v1/sales/price-agreements/:id/actions/approve` | `sal.price_agreement.approve` |
| POST | `/api/v1/sales/price-agreements/:id/actions/cancel` | `sal.price_agreement.manage` |
| GET | `/api/v1/sales/customers/:id/statement` | `sal.statement.view` |
| GET | `/api/v1/sales/customers/:id/statement/export` | `sal.statement.export` |
| POST | `/api/v1/sales/customers/:id/statement/send` | `sal.statement.export` |
| GET | `/api/v1/sales/reports/aging` | `sal.aging.view` |
| GET | `/api/v1/sales/reports/customer-analytics` | `sal.report.view` |
| GET | `/api/v1/sales/voucher-types` | `sal.voucher_type.view` |
| PUT | `/api/v1/sales/voucher-types` | `sal.voucher_type.configure` |
| GET | `/api/v1/sales/receipt-vouchers` | `sal.receipt_voucher.view` |
| GET | `/api/v1/sales/receipt-vouchers/:id` | `sal.receipt_voucher.view` |
| POST | `/api/v1/sales/receipt-vouchers` | `sal.receipt_voucher.create` |
| PATCH | `/api/v1/sales/receipt-vouchers/:id` | `sal.receipt_voucher.create` |
| POST | `/api/v1/sales/receipt-vouchers/:id/cancel` | `sal.receipt_voucher.create` |
| POST | `/api/v1/sales/receipt-vouchers/:id/post` | `sal.receipt_voucher.post` |
| POST | `/api/v1/sales/receipt-vouchers/:id/void` | `sal.receipt_voucher.void` |
| POST | `/api/v1/sales/receipt-vouchers/:id/cheque/:action` | `sal.cheque.manage` |
| GET | `/api/v1/sales/payment-vouchers` | `sal.payment_voucher.view` |
| GET | `/api/v1/sales/payment-vouchers/:id` | `sal.payment_voucher.view` |
| POST | `/api/v1/sales/payment-vouchers` | `sal.payment_voucher.create` |
| POST | `/api/v1/sales/payment-vouchers/:id/cancel` | `sal.payment_voucher.create` |
| POST | `/api/v1/sales/payment-vouchers/:id/approve` | `sal.payment_voucher.approve` |
| POST | `/api/v1/sales/payment-vouchers/:id/post` | `sal.payment_voucher.post` |
| POST | `/api/v1/sales/payment-vouchers/:id/void` | `sal.payment_voucher.void` |

Extra permissions checked inside services: `sal.credit_hold.override`,
`sal.invoice.void_approve`, `sal.receipt_voucher.void_approve`,
`sal.payment_voucher.void_approve`, `sal.payment_voucher.approve`, `sal.credit_note.approve`,
`sal.cheque.manage`, `acc.journal-entry.void` (accounting, for voids).

Role grants (seed 061): OWNER / GENERAL_MANAGER / CFO all; ACCOUNTANT / HQ_ACCOUNTANT all except
override, the three void_approve, write_off, voucher_type.configure, settings.configure;
BRANCH_MANAGER operational subset; CASHIER / SHIFT_SUPERVISOR `sal.customer.view`; AUDITOR all `.view`.

## 4. Error codes (business rules are 422, state conflicts 409)

409: `CREDIT_LIMIT_EXCEEDED` (+ credit_limit, outstanding, exposure, requested, available),
`SAL_CUSTOMER_BLACKLISTED|ON_HOLD|INACTIVE`, `SAL_INVOICE_STATUS_INVALID`, `SAL_APPROVAL_REQUIRED`,
`SAL_RECEIPT_NOT_EDITABLE`, `SAL_RECEIPT_STATUS_INVALID`, `SAL_CHEQUE_DUPLICATE`,
`SAL_CHEQUE_STATUS_INVALID`, `SAL_CHEQUE_CLEARED`, `SAL_NOT_A_LIVE_CHEQUE`,
`SAL_PAYMENT_STATUS_INVALID`, `SAL_CREDIT_NOTE_STATUS_INVALID`, `SAL_DOCUMENT_STATUS_INVALID`,
`SAL_DOCUMENT_ALREADY_INVOICED|DELIVERED`, `SAL_CONTRACT_PERIOD_BILLED`, `SAL_MILESTONE_BILLED`.
422: `SAL_ALLOCATION_EXCEEDS_VOUCHER_BALANCE|INVOICE_BALANCE`, `SAL_ALLOCATION_CUSTOMER_MISMATCH`,
`SAL_ALLOCATION_CURRENCY_MISMATCH`, `SAL_CREDIT_EXCEEDS_INVOICE_BALANCE`, `SAL_CREDIT_LINE_*`,
`SAL_REFUND_EXCEEDS_CREDIT|DEPOSIT`, `SAL_APPROVER_MUST_DIFFER`, `SAL_APPROVER_NOT_ALLOWED`,
`SAL_CHEQUE_DETAILS_REQUIRED`, `SAL_CHEQUE_REPLACEMENT_REQUIRED`, `SAL_CTR_UNVERIFIED`,
`SAL_CTR_CONTRACT_NOT_FOUND|NOT_SIGNED`, `SAL_CONTRACT_SCHEDULE_INVALID`, `SAL_QUOTE_EXPIRED`,
`SAL_DELIVERY_EXCEEDS_ORDER`, `SAL_INVOICE_EXCEEDS_DOCUMENT`, `SAL_CURRENCY_MISMATCH`,
`RPT_RANGE_TOO_LARGE` (statement > 24 months), `RPT_COMPARISON_OVERLAP`, `RPT_RANGE_INVALID`,
`IDEMPOTENCY_KEY_REUSED`. 403: `PERMISSION_DENIED`, `SCOPE_OUT_OF_BOUNDS`, `ENTITLEMENT_EXCEEDED`.

## 5. Known gaps and risks (be honest)

* NOT compiled, linted or run. Expect a round of type/lint fixes (strict typing was followed:
  no `any`, generics on knex results, typed catches, but unverified).
* No PDF / XLSX libraries exist in the project: statements export as JSON and CSV only.
* Statement e-mail goes through `StatementMailer`; default `LogStatementMailer` only logs and
  records the send in `sal_statement_sends` (`MailService.send` is private).
* E-invoice (JoFotara/ZATCA) and CTR are stubs behind gateways (`NoopEInvoiceGateway`,
  `TableCtrContractGateway` which looks for `app.ctr_catering_contracts`).
* Aging is a live query over current balances (no materialized view); `as_of` only moves the
  bucket boundaries, it does not reconstruct historical balances.
* Tax exemption consumption (`source_document_id` on a non-preview compute) commits in the tax
  engine's own transaction; if the later SAL transaction fails the exemption stays consumed.
* Void is not atomic: the journal reversal commits first, then the SAL rows update in a second
  transaction (same pattern as PUR). A failure between them needs manual repair.
* Contract/milestone invoice creation and the document -> invoice progress update are separate
  transactions from `createDraft` (progress is derived and re-synced, so a retry is safe).
  A monthly contract whose period was already billed by hand keeps raising a (deduped) alert.
* `sal_documents.invoice_id` has no FK (an order can have several invoices; the real link is
  `sal_invoices.source_document_id`).
* Receipts are accepted for blacklisted / on-hold customers (money in is never refused).
* Credit-note allocation targets are invoices only; moving a credit uses `/credit-notes/:id/apply`.
* Bounced-cheque write-off only changes the cheque status; writing off the debt is the invoice
  `write-off` action.
* Payment-voucher refunds of AR type without a credit note count against the credit limit
  (they raise what the customer owes).
