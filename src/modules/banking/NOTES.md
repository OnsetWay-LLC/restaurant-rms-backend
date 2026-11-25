# Banking (BNK) + issued cheques (CHQ) - W1_BANKING

Migration `20261104100000_banking.ts` - seed `069_banking_permissions.ts` - module `BankingModule`
(registered once in `app.module.ts`). Implements FR-BNK-001/002/003/005/006/007/008, FR-ACC-020
(+ BR-ACC-20), FR-CHQ-001/002/003/008. Nothing was run (no npm/network); the module type-checks
against stubs (`/tmp/bnk-tc`), pure logic (CSV/MT940 parsers, matching engine, IBAN) was unit-run.

## Files
```
banking.module.ts            banking.controllers.ts   cheques.controllers.ts   banking.types.ts
common/bnk-support.service.ts   (book access, account checks, period guard, audit events, GL balance)
dto/banking.dto.ts           dto/cheques.dto.ts
bank-accounts/bank-accounts.service.ts     (BNK-001 accounts, BNK-002 gateways, IBAN check)
deposits/deposits.service.ts               (BNK-003)
statements/statement-parsers.ts + statements.service.ts   (BNK-005)
matching/matching.engine.ts + matching.service.ts         (BNK-006)
unmatched/unmatched.service.ts             (BNK-007)
reconciliation/reconciliation.service.ts   (BNK-008, ACC-020)
cheques/cheque-books.service.ts + cheques.service.ts      (CHQ-001/002/003/008)
```
Tables: `bnk_bank_accounts, bnk_gateway_accounts, bnk_cash_deposits, bnk_deposit_sources,
bnk_statement_imports, bnk_statement_lines, bnk_reconciliation_matches, bnk_unmatched_items,
bnk_reconciliation_sessions, bnk_events (audit), chq_cheque_books, chq_issued_cheques,
chq_cheque_history`; sequences `bnk_deposit_number_seq, bnk_recon_number_seq` (granted in the migration).

## Endpoints (all under /api/v1)
| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | banking/bank-accounts | bnk.bank_account.view | page, limit, is_active |
| GET | banking/bank-accounts/:id | bnk.bank_account.view | includes gl account, pending_items |
| GET | banking/bank-accounts/:id/reconciliation-status | bnk.reconciliation_report.view | reconciled_through, unmatched counts |
| POST | banking/bank-accounts | bnk.bank_account.configure | bank_name, account_number, currency_code, gl_account_id (+ iban, swift_bic, account_name, fee_account_id, interest_account_id, cheques_payable_account_id) |
| PATCH | banking/bank-accounts/:id | bnk.bank_account.configure | GL account and currency are immutable |
| POST | banking/bank-accounts/:id/actions/deactivate | bnk.bank_account.configure | confirm_pending_items must equal the pending count (BR-BNK-08) |
| GET/POST/PATCH | banking/gateway-accounts[/:id] | view / configure | gateway_code, name, bank_account_id, payment_method_code, statement_keyword, settlement_days |
| GET | banking/cash-deposits[/:id] | bnk.deposit.view | |
| POST | banking/cash-deposits | bnk.deposit.create | **Idempotency-Key**; source_type cash_session (sessions[]) or treasury (source_account_id, amount); creates `draft` |
| POST | banking/cash-deposits/:id/actions/approve | bnk.deposit.approve | posts the JE, `posted` |
| POST | banking/cash-deposits/:id/actions/void | bnk.deposit.void | draft: cancelled at once; posted: records a void REQUEST (reason) |
| POST | banking/cash-deposits/:id/actions/void-approve | bnk.deposit.void_approve | different user; reverses the JE |
| POST | banking/cash-deposits/:id/actions/void-reject | bnk.deposit.void_approve | drops the request |
| POST | banking/statement-imports | bnk.statement_import.create | multipart: `file`, `bank_account_id`, optional `file_format` |
| GET | banking/statement-imports[/:id[/lines]] | bnk.statement_import.view | lines: page, limit, match_status |
| POST | banking/statement-imports/:id/actions/auto-match | bnk.reconciliation.create | body threshold (default 85), window_days (default 3) |
| POST | banking/statement-imports/:id/actions/void | bnk.statement_import.create | only if no line is matched/classified |
| GET | banking/reconciliation-matches | bnk.reconciliation.view | bank_account_id, match_status |
| GET | banking/reconciliation-matches/candidates/:statementLineId | bnk.reconciliation.view | book movements with same amount, scored |
| POST | banking/reconciliation-matches | bnk.reconciliation.create | manual match {statement_line_id, journal_line_id} |
| POST | banking/reconciliation-matches/:id/actions/confirm | bnk.reconciliation.approve | confirm a suggested (< threshold) match |
| POST | banking/reconciliation-matches/:id/actions/unmatch | bnk.reconciliation.create | {reason} |
| GET | banking/unmatched-items[/:id] | bnk.unmatched_item.view | work list = statement lines not matched (+ resolved items) |
| POST / PATCH :id | banking/unmatched-items | bnk.unmatched_item.update | {statement_line_id, item_type, counter_account_id?, notes?} |
| POST | banking/unmatched-items/:id/actions/post-journal | bnk.unmatched_item.update | **Idempotency-Key**; requests posting |
| POST | banking/unmatched-items/:id/actions/approve | bnk.unmatched_item.approve | posts the JE, resolves the item |
| POST | banking/reconciliation-reports | bnk.reconciliation_report.export | {bank_account_id, period_start, period_end}; returns approved one if it exists |
| GET | banking/reconciliation-reports[/:id[/export]] | bnk.reconciliation_report.view | export = CSV (draft is watermarked) |
| POST | banking/reconciliation-reports/:id/actions/approve | bnk.reconciliation_report.approve | variance must be 0; locks the range |
| POST | banking/reconciliation-reports/:id/actions/reopen | bnk.reconciliation_report.reopen | {reason}; latest approved first |
| GET/POST/PATCH | cheques/books[/:id] | chq.cheque-book.view / create | POST needs **Idempotency-Key** |
| POST | cheques/books/:id/actions/cancel | chq.cheque-book.cancel | {reason} |
| GET | cheques, cheques/:id | chq.check.view | filters: bank_account_id, supplier_id, status, due_from, due_to |
| POST | cheques | chq.check.create | **Idempotency-Key**; {cheque_book_id, payment_voucher_id, amount, issue_date, due_date, currency_code?, invoice_id?} |
| PATCH | cheques/:id/due-date | chq.check.create | pending only, keeps post-dated class |
| POST | cheques/:id/actions/clear | chq.check.clear | {cleared_on} |
| POST | cheques/:id/actions/cancel | chq.check.cancel | {reason} |
| POST | cheques/:id/actions/stop-payment | chq.check.stop-payment | {reason, bank_reference_no?} |

## Accounting (all through `PostingService.postEntry`, one transaction with the state change)
* Book scope: the bank account belongs to the book of its GL account (`bnk_bank_accounts.branch_id`); access uses `BookAccessService` (same rules as vouchers). Period guard: `FiscalService.assertDatePostable` at create AND approve (BR-BNK-11) plus the posting service itself.
* **Deposit** (approve): Dr bank GL / Cr `cash_drawer` (mapping key, per session branch) for sessions, or Cr the chosen treasury cash account. Cap: session = `ses_blind_counts.counted_total` minus non-voided deposit sources (draft counts); treasury = GL balance minus other drafts. `entry_type receipt`, `source_module bnk`, `source_event_id deposit:<id>`.
* **Void**: request (bnk.deposit.void) then approval by another user (bnk.deposit.void_approve) -> `JournalEntriesService.reverseEntry` (the approver also needs `acc.journal-entry.void`, like cash vouchers). A matched deposit must be unmatched first.
* **Unmatched fee/interest** (approve): fee Dr counter(expense) / Cr bank; interest Dr bank / Cr counter(revenue). Counter = item.counter_account_id, else the bank account default (`fee_account_id` / `interest_account_id`). Never a tax line (BR-BNK-13). The new bank line is linked as an `adjustment` match so the statement line becomes `matched`.
* **Post-dated issued cheque** (due > issue): the supplier payment voucher (PUR, paid from the bank GL, `payment_method cheque`) already did Dr supplier / Cr bank. Issue posts Dr bank GL / Cr `cheques_payable_account_id` (a liability chosen on the bank account); clear posts Dr cheques payable / Cr bank GL. A cheque dated at issue posts nothing (clearing is status only). Cancel / stop-payment of a post-dated cheque reverses the issue entry; the response then says `next_step: void_supplier_payment` (void it with `POST /purchasing/payments/:voucherId/void`).
* **No new mapping keys and no change to accounting.constants.ts** (decision: the fee, interest and cheques-payable accounts are per bank account). Nothing for the LOY agent to do.

## FR-ACC-020 / BR-ACC-20 lock
Approving a reconciliation report sets `bnk_bank_accounts.reconciled_through = period_end`. DB triggers (`trg_bnk_guard_reconciled_line` before insert on `acc_journal_lines`, `trg_bnk_guard_reconciled_entry` before posted->reversed on `acc_journal_entries`) refuse any movement of the bank GL account dated on/before that day (types opening/closing exempt). BNK services pre-check and return 409 `BNK_RECONCILED_RANGE_LOCKED`; a movement made by another module (voucher, PUR payment) hits the trigger and surfaces as a raw `BNK_RECONCILED_RANGE_LOCKED: ...` Postgres error (HTTP 500 today). **Recommended follow-up for the lead**: map message prefix `BNK_RECONCILED_RANGE_LOCKED` to HTTP 423 in a global exception filter. Reopen (`actions/reopen`) lowers the date again.

## Matching rules
Targets are the posted, non-reversed, non-reversal journal lines of the bank GL account not already matched (so deposits, cheque clearances, vouchers and gateway settlements are all candidates). Stage 1: reference/receipt/cheque number appears in the movement's text (entry + line description, voucher reference, deposit receipt no, cheque no) and the amount is equal -> `auto_exact`, 100. Stage 2: equal amount and date inside the window -> `auto_fuzzy`, score 60 + up to 30 (date closeness) + up to 10 (text similarity); `>= threshold` (85) = `matched`, else `suggested` (`partially_matched`, needs `actions/confirm`). Several equally good candidates = left unmatched (reported as `ambiguous`). Window is per gateway: a statement line containing a gateway `statement_keyword` uses its `settlement_days`. Re-running only processes lines that are still `unmatched` (idempotent).

## Reconciliation report
adjusted bank = statement balance + book movements not yet on the statement; adjusted book = book balance + statement lines not yet in the books; variance = difference (must be 0 to approve; recomputed at approval). Book movements dated before the first imported statement are not listed (import statements from the first month in use). Statement balance = running balance of the last line <= period end (MT940 always has it; CSV when it has a balance column), otherwise opening balance + sum.

## Decisions / assumptions (answers to the audit questions)
1. Built in full (statement import, matching, fees, report, lock).
2. Statement duplicate = any overlapping date range or same file hash for the same bank account (stricter than "same range"); a mistaken import is voided (`actions/void`), never deleted.
3. Deposit void approval and unmatched-item approval are two-step (permission + different user for the void).
4. Issued cheque statuses: `pending -> cleared | cancelled` (stop payment = cancelled with `stop_payment_reason`). `deposited`/`bounced` of the SRS apply to received cheques and are not modelled for issued ones.
5. Audit trail: `bnk_events` (append-only table) instead of the central `audit_log`, which does not exist in this backend.

## Known gaps (not built)
FR-BNK-004 transfers between accounts, FR-BNK-009..012 checklist/year-close UI (existing year-close untouched), OFX/CAMT.053 and API pull, background jobs / BullMQ (everything is synchronous), PDF export (CSV only), gateway settlement amounts from POS (matching relies on the bank GL movements the accountant posts), FR-CHQ-004..007/009/010 (state history for received cheques, bounce, replace, due alerts job), cheque-bounce indicator per supplier (BR-CHQ-05), multi-currency deposits (rejected 400 on mismatch), entitlements limits.
