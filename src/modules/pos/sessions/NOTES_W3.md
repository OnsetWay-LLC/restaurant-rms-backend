# W3_HR_SES — SES notes (FR-SES-011/012/013 operating periods, FR-SES-014 settlements)

## Files

NEW: `ses-period-guard.ts` (plain functions), `ses-periods.service.ts`, `ses-settlements.service.ts`, `ses-periods.controllers.ts`, `dto/ses-period.dto.ts`.
EDITED: `ses-shifts.service.ts` (open, close), `ses-cash.service.ts` (open cash session, add movement, decide movement, count, approve variance) — each gets ONE guard call; `../pos.module.ts` (3 controllers registered BEFORE `ShiftsController`, 2 providers).

## Endpoints (prefix /api/v1/work-periods)

| Method   | Path                                  | Permission                                                                                        |
| -------- | ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| GET      | periods?branch_id&status              | ses.period.view                                                                                   |
| POST     | periods                               | ses.period.update — `{branch_id?, period_type daily/weekly/monthly, name?, start_date, end_date}` |
| GET      | periods/:id, periods/:id/readiness    | ses.period.view                                                                                   |
| POST     | periods/:id/actions/close             | ses.period.update — `{acc_period_id?}`, Idempotency-Key honoured                                  |
| POST     | periods/:id/actions/reopen            | ses.period.approve — `{reason >= 20 chars}`, Idempotency-Key honoured                             |
| GET      | locked-exceptions?branch_id&status    | ses.period.view                                                                                   |
| POST     | locked-exceptions/:id/actions/resolve | ses.period.update — `{resolution_note}`                                                           |
| GET/POST | settlements                           | ses.settlement.view / .update (Idempotency-Key on POST)                                           |
| GET      | settlements/:id                       | ses.settlement.view — batch, matches, unmatched payments                                          |
| POST     | settlements/:id/actions/set-settled   | ses.settlement.update — `{settled_amount, fee_amount?, bank_reference?, notes?}`                  |
| POST     | settlements/:id/actions/match         | ses.settlement.update — `{pos_payment_id, bank_reference, bank_statement_line_id?}`               |

## Errors

SES_PERIOD_LOCKED (HTTP 423, `period{}`), SES_PERIOD_RANGE_OVERLAP / SES_PERIOD_INCOMPLETE_DAYS (`unclosed_days[]`) / SES_VARIANCE_UNRESOLVED / SES_PERIOD_NOT_ENDED / SES_PERIOD_RANGE_INVALID (422), SES_PERIOD_ALREADY_CLOSED / SES_PERIOD_NOT_CLOSED (409), SES_PERIOD_NOT_FOUND (404); SES_SETTLEMENT_NO_PAYMENTS, SES_SETTLEMENT_PAYMENT_NOT_IN_BATCH, SES_SETTLEMENT_RANGE_INVALID (422), SES_SETTLEMENT_ALREADY_MATCHED (409).

## Behaviour

- Lock = a CLOSED `ses_periods` row with start <= business_date <= end and branch_id = the branch or NULL (all branches). Reopened/open periods do not lock. Guarded writes: open shift, close shift, open cash session, cash movement (create + approve/reject), blind count, variance approval. Not guarded (read-only or out of scope): handovers, business-day close, POS orders/payments (they write into the open shift; a closed period can only exist for past, fully closed days).
- Close checks: period ended (end_date < today in the restaurant timezone), every (branch, date) that has work periods has a closed `ses_business_days` row, no `flagged` variance. A reopened period must pass the same checks again.
- Reopen: status `reopened`, reason/user/time stored, `reopen_count`; audit event carries `frequent_reopen` when >= 2 reopens in 30 days; response `warnings[]` says ACC is NOT reopened and flags a later closed period.
- Every refused write: audit event `ses.period.write_blocked` (written outside the transaction); a refused write that carries a `client_generated_id` (offline sync) also creates a `ses_sync_locked_exceptions` memo for the accountant.
- Settlement: expected = sum(amount + tip) of completed payments of that method/branch with order business_date in the range; variance = settled - expected; unexplained = variance + fee; status draft (no settled amount) / matched (within tolerance and every payment matched) / partially_matched / disputed (beyond tolerance, default tolerance 0.5). pos_payments is never written (BR-SES-13); a payment can be matched once (unique).

## Gaps

- Closing a period does NOT call ACC `periods/{id}/actions/close` (status `closing` unused); `acc_period_id` is an optional plain uuid link. To wire later: call the ACC period close service inside `SesPeriodsService.close` and keep `closing` on failure.
- No bank statement import (BNK absent): `bank_reference` is free text, `bank_statement_line_id` a plain uuid. No `ses.settlement.export` endpoint.
- Settlement refunds (pos_refunds) are not netted from expected.
- SHF items (one open shift per user, order transfer) are out of this wave.
