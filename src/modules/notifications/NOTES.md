# Z2_FIN - finance gaps (wave 4)

Additive except the three items marked BREAKING. Migration: `20261109220000_finance_gaps_z2` (with down). Seed: `096_finance_gaps_z2_permissions`.
npm install needed: none (Node `fetch`, `node:http2`, `node:crypto`).
NOT run: real `npm run build`, `npm run lint`, the migration on PostgreSQL, any HTTP call. TypeScript was checked only with a stub harness (nest/express/class-validator typed as `any`) and showed no errors in the touched files except stub artifacts. See briefs/Z2_FIN_TESTPLAN.md.

New env: `NTF_SECRET_KEY` (32 bytes, hex or base64; encrypts FCM/APNs credentials; without it a channel cannot be configured), `NTF_DELIVERY_DISABLED=true` (stops the delivery worker). SMTP env is unchanged (SMTP_HOST, SMTP_USER, SMTP_PASSWORD, MAIL_FROM).

## 1. FX gain/loss on cross-currency bank transfers
- `transfers.service.ts approve()`: when the two accounts have different currencies the entry is posted in the base currency: Dr to-account (amount x to-ledger-rate), Cr from-account (amount x from-ledger-rate), the difference on the `fx_gain_loss` mapping (credit = gain, debit = loss), lines carry currency / original amounts / rate / snapshot. `precomputed_fx` is passed so PostingService does not convert again.
- Bug fixed on the way: a cross-currency transfer used to fail with JOURNAL_ENTRY_UNBALANCED (raw debit != raw credit before conversion).
- Saved on the transfer: fx_base_currency, fx_from_rate, fx_to_rate, fx_base_from, fx_base_to, fx_gain_loss, fx_is_stale.
- New `POST /banking/transfers/actions/preview-fx` (no write).
- Missing ledger rate: 422 from FxRatesService on approve; preview answers kind=unknown.

## 2. Cheque bounce reopens the invoice
- Supplier side (new): `ChequeReopenService`. `POST /cheques/:id/actions/bounce` now (default `reopen_invoices` true) cuts the live `pur_invoice_payments` rows paid with the voucher of the cheque (newest first, or only the cheque's invoice), lowers `pur_invoices.paid_amount` (so the derived payment_status goes back to unpaid/partial), writes a `payment_bounced` document event and posts Dr (cheques payable if post-dated, else bank GL) / Cr supplier for the full cheque amount (source_event_id `bounce-reopen:<id>`). A fully cut row is voided with `bounce_open=true`.
- `reopen_invoices:false` keeps the old behaviour (liability parked).
- `POST /cheques/:id/actions/replace` on a reopened cheque posts Dr supplier / Cr bank for the new cheque and re-allocates open invoices (`repay:<id>`).
- Voucher remainder: money cut by a bounce is not "unallocated" (view field `bounced_amount`, allocation `bounced`).
- Limit: an FX allocation (settlement_rate set) is refused with 422 CHQ_BOUNCE_FX_PAYMENT (reverse it by hand).
- Customer side: already done in SAL (`ReceiptVouchersService.chequeAction` bounce voids the allocations = invoice reopened, posts Dr customer / Cr cheques under collection) and POS cheques (customer debt + blacklist). Verified by reading, not rebuilt.

## 3. Cheque alerts by e-mail
- `ChequeAlertsService.run()` sends through `notifySafe({deliver:{in_app, email}})`. `chq_alert_log` keeps `channels`, `notification_id`, `email_status` (queued | not_configured | no_recipients | failed), `email_error`; `GET /cheques/alerts` adds `email_delivery` (counts from ntf_deliveries: sent/failed/pending/skipped). Run result adds failed, email_queued, email_not_configured, email_no_recipients.
- An alert config with email only used to be logged skipped_no_channel; now it is real.

## 4. Hierarchical period close (BR-ORG-13/14/15)
- `org_period_closures` (one row per period + branch; the head-office row is the group), `org_period_adjustments`, `org_settings.hierarchical_close_enforced` (default true), `period_reopen_max_days` (14).
- Routes under `/organization/accounting-periods` (see contract). Close: children first (hierarchy as of the period end), period must have ended, no draft/pending entries unless override_pending. Group (head office) close calls `FiscalService.closePeriod`.
- BREAKING: `POST /accounting/periods/:id/actions/close` returns 409 PERIOD_BRANCHES_NOT_CLOSED until every non-archived branch is closed. Switch off with PATCH /organization/settings `hierarchical_close_enforced:false`.
- A closed branch rejects postings: `FiscalService.assertDatePostable` (409 PERIOD_CLOSED + branch_id; only when the poster passes bookIds) and `ActivationService.check`.
- Reopen: `org.period.reopen`, reason, expected_close_date within `period_reopen_max_days`; parent closed -> 409 PERIOD_PARENT_CLOSED unless `cascade:true` (company period reopened through FiscalService, subject to its grace window). Entries posted in the window are listed live and frozen into `org_period_adjustments` on the next close. Daily job: `org.period.reopen_overdue`.
- Not done: reopening a branch whose fiscal year is formally closed is not checked here (posting stays blocked by the year close).

## 5. Idempotency-Key on supplier payments (BREAKING)
- Required on `POST /purchasing/payments` and `/invoices/:id/payments` (as before: 400 IDEMPOTENCY_KEY_REQUIRED); optional on `/payments/:id/void` and `/invoices/:id/allocate`.
- Same key + same body -> the first response with header `Idempotency-Replayed: true` (false on the first call). Body compared as canonical JSON (key order irrelevant).
- Same key + different body -> 409 IDEMPOTENCY_KEY_REUSED (was 422). Still running -> 409 IDEMPOTENCY_IN_PROGRESS. A failed call frees the key. Keys expire after 7 days, purged hourly.
- Gap: the response is stored after the payment transaction commits; a crash between the two leaves an in-progress key that blocks that key until it expires (use a new key after checking the voucher list).

## 6. Statement e-mail honest failure (BREAKING)
- `POST /sales/customers/:id/statement/send` (sal.statement.export): a failed mail used to be HTTP 200 `status:"failed"`. Now 503 (service not configured) or 502 with `{code:'SAL_STATEMENT_EMAIL_FAILED', reason_code, message, detail, email, provider, send_id}`. The `sal_statement_sends` row is still written (status failed, error = "CODE: message").

## 7. Push (FCM / APNs) and e-mail channels
- `notifications/channels/`: `FcmPushProvider` (HTTP v1, service-account JWT RS256), `ApnsPushProvider` (HTTP/2, ES256 provider token), `PushDispatcherService` (also bound as `DRC_PUSH_PROVIDER` in direct-channels.module.ts), `NtfChannelsService` (settings, encrypted secret, test, readiness), `NtfDevicesService`, `NtfDeliveryService` (queue worker, 30 s, retries 1/5/30/120/360 min then dead, quiet hours for non-urgent, invalid tokens deactivated).
- Disabled until configured: a channel is "ready" only when enabled AND credentials saved. Not ready -> deliveries are recorded `skipped` / CHANNEL_NOT_CONFIGURED (never "sent"). The customer push (DRC) keeps the old log-only mock behaviour until FCM/APNs is configured.
- Notification preferences email/push are now persisted (they were forced false); `available` in the preferences view tells the UI whether the channel exists.
- Permission: `ntf.settings.configure` (existing) for channels and deliveries; devices need only login.

## Status after X1_REMAINING (2026-11-10)
Re-read for fixable gaps: the Idempotency-Key crash gap (response stored after commit) and `CHQ_BOUNCE_FX_PAYMENT` are NOT fixable safely in code (a stale key cannot be told from a payment that really committed without a per-module lookup); they stay as documented above.

## Merge risks
direct-channels.module.ts (Z1_GLUE also touches DRC), notifications.service.ts / notifications-core.module.ts (shared), fiscal.service.ts, org-ext.module.ts, org-jobs.service.ts, notification-types.ts (three org.period.* types appended).
