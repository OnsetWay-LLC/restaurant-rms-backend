# MKT — marketing campaigns and messaging (SRS م-2)

Built without running `npm`/`tsc`/`eslint` (not available to the agent). Everything below is unverified by a compiler: run `npm run build && npm run lint` first and fix what they report.

## Wiring the lead must do
1. `app.module.ts`: import `MarketingModule` (from `src/modules/marketing/marketing.module`).
2. Run migration `20261102130000_create_marketing.ts` and seed `062_marketing_permissions.ts` (after 058; 059/060 are LOY/PRM).
3. Env: `MKT_SECRET_KEY` (16+ chars) is needed only to store provider credentials (AES-256-GCM). `MKT_JOBS_DISABLED=1` turns the timers off (second instance / tests).
4. No CRM/POS file was edited. Optional integration points (none required for the module to work):
   - CRM customer form / POS customer capture: when the customer ticks "I agree to receive marketing", call `ConsentsService.record({customer_id, channels:['sms',...], source:'pos', consent_text}, user)`. The CRM data-processing consent (`crm_customers.consent_*`) is NOT used as marketing consent (BR-MKT-03). `MarketingModule` exports `ConsentsService`, `SuppressionsService`, `CampaignsService`, `AutomationsService`, `MessageProviderRegistry`.
   - Customer anonymization (CRM DSAR): messages for an anonymized/merged customer are cancelled at delivery automatically (`CUSTOMER_UNAVAILABLE`).
   - INV/COGS: `mkt_attributions.cogs_amount` / `margin_amount` are null until a COGS source is wired; then margin and ROI in the reports light up (code already reads `margin_amount`). Needed: per invoice COGS from INV; fill the two columns for rows with `reversed_at IS NULL`.
   - PRM: coupon attribution is automatic when `prm_coupons` and `prm_coupon_redemptions` exist (matches `campaign.coupon_code` to `prm_coupons.code`, redemption `status='redeemed'`, joined to `pos_invoices.order_id`). The campaign `coupon_code` is only substituted into `{{coupon_code}}`; creating that coupon in PRM is manual.
   - LOY: audience type `loyalty_expiry` reads `loy_point_lots` (customer_id, expires_at, points_remaining, expired_at) guarded by an `information_schema` check; it returns 422 `MKT_AUDIENCE_UNAVAILABLE` if the table is missing.
5. Plugging in a real provider (SMS / WhatsApp / e-mail / push): write a class implementing `MessageProvider` (`providers/message-provider.ts`: `code`, `channels`, `send(request)`), then call `MessageProviderRegistry.register(instance)` at startup (e.g. `onModuleInit` of the new module). Insert/PATCH the row in `mkt_provider_configs` (`POST /marketing/providers`) and `POST /marketing/providers/:id/activate` (one active provider per channel; the default `log` rows stay and are active until replaced). `send` returns `{ok, status?, providerMessageId?, retryable?, authError?, errorCode?}`. Webhook adapters convert the vendor payload to the normalized shape below.

## Files
- `marketing.module.ts`, `marketing.constants.ts`, `marketing.controllers.ts` (staff API), `marketing-public.controllers.ts` (public unsubscribe, click redirect, provider webhooks), `dto/marketing.dto.ts`
- `common/mkt-util.ts` (tokens, AES, template render, GSM-7/UCS-2 segment counting, time-zone window maths, permission helper), `common/mkt-types.ts`
- `settings/settings.service.ts` (quiet hours, blocked days, frequency cap, costs, attribution default)
- `providers/` — `message-provider.ts` (interface), `log.provider.ts` (default, writes `mkt_message_log`), `provider-registry.service.ts`, `provider-configs.service.ts`
- `templates/templates.service.ts`, `consents/consents.service.ts`, `suppressions/suppressions.service.ts`
- `audience/audience.service.ts` (segment / occasion / filter / loyalty_expiry / all_consented)
- `campaigns/campaigns.service.ts` (lifecycle), `campaigns/budgets.service.ts`
- `sending/dispatcher.service.ts` (the sender), `sending/mkt-jobs.service.ts` (timers)
- `automations/automations.service.ts`, `reports/reports.service.ts` (delivery report, attribution, ROI), `webhooks/webhooks.service.ts`
- Migration `20261102130000_create_marketing.ts` (tables `mkt_settings, mkt_provider_configs, mkt_templates, mkt_campaigns, mkt_automations, mkt_automation_enrollments, mkt_messages, mkt_message_log, mkt_consents, mkt_unsubscribe_tokens, mkt_suppressions, mkt_budgets, mkt_attributions`); seed `062_marketing_permissions.ts` (20 permissions, `owner_module 'MKT'`).

## Behaviour summary
- **Consent** (`mkt_consents`): append-only (trigger blocks UPDATE/DELETE). Current state per (customer, channel) = row with highest `seq`; must be `granted` and not expired (`expires_at`, optional `consent_validity_months` setting). Withdrawal = new row. Unsubscribe links withdraw the chosen channels.
- **Never message without channel consent (BR-MKT-03/05)**: checked at audience build (reported as `suppressed_no_consent`) AND again immediately before each delivery. Fallback channel is tried only if it has consent. Transactional templates (`message_class='transactional'`) skip consent, suppression, frequency cap and quiet hours.
- **Suppression list** (`mkt_suppressions`): by phone / e-mail / customer id, per channel or `all`; lift needs reason >= 10 chars and keeps the row; expiry implicit. Checked at delivery (`suppressed_blocklist`). STOP / إلغاء replies (webhook `inbound`) add a phone suppression for the channel + withdraw consent.
- **Opt-out**: marketing templates must contain `{{unsubscribe_url}}` in every language body (push is exempt) -> `MISSING_OPT_OUT` at schedule/launch.
- **Quiet hours**: allowed window `window_start`-`window_end` in the restaurant time zone (`restaurants` profile `timezone`) and `blocked_dates`. The sender defers every queued marketing message to the next opening (`defer_reason`), no loss/duplicates. Campaign `send_window_policy`: `defer` (default) or `reject` (launch/schedule outside window -> 422 `OUTSIDE_SEND_WINDOW`).
- **Frequency cap**: max `freq_cap_count` marketing messages per customer per `freq_cap_hours` -> `suppressed_frequency_cap`.
- **Idempotency**: `mkt_messages.idempotency_key` (`c:<campaign>:<customer>` / `a:<automation>:<customer>:<trigger_key>`) and unique (campaign, customer, channel); launch needs `Idempotency-Key` header and replays return the first result; the same key on another campaign -> 409 `IDEMPOTENCY_KEY_REUSED`. Claim uses `FOR UPDATE SKIP LOCKED`; messages stuck in `sending` > 5 min are re-queued.
- **Retries**: provider error with `retryable` -> backoff 2 then 4 minutes, max 3 attempts, then `failed`. `authError` pauses the campaign (`pause_reason provider_auth_error`). Budget cap / credit exhausted pauses it (`stopped_budget_cap`, `insufficient_credit`); resume with `/resume`.
- **Cost**: SMS = segments (GSM-7 160/153, UCS-2 70/67) x unit; other channels 1 unit. `channel_costs` in settings. Credit: `mkt_provider_configs.credit_balance` (null = unlimited) -> `INSUFFICIENT_<CHANNEL>_CREDIT`; monthly caps `mkt_budgets` (channel or `all`) -> `BUDGET_EXCEEDED`; spent is computed from sent messages, never stored. Campaign `budget_limit` also checked.
- **Lifecycle**: draft -> scheduled -> running -> completed; paused; cancelled (queued messages cancelled, real cost kept); failed (scheduled start refused). Completed automatically when nothing is queued/sending.
- **Control group**: `control_group_pct` (0-50) deterministic by SHA-256(campaign:customer); control messages are `control_holdout` and never sent. Report shows treated vs control revenue per customer; `conclusive` only when both groups >= 100 (BR-MKT-12).
- **Attribution**: invoice of the customer within `attribution_window_days` (campaign value, else setting, default 7) after `sent_at` (control: after `started_at`); coupon beats window; one campaign per invoice; refunded invoices are marked `reversed_at` (no delete). Recomputed hourly for campaigns still inside their window and on `POST .../recompute-attribution`. Revenue = `subtotal - discount_total`.
- **Tracking**: `delivered` set by the provider result or webhook; `clicked_at` / `opened_at` by the redirect `GET /public/marketing/c/:token` (message `link_url`, token in `{{link_url}}`) or webhook events.
- **Automations**: triggers `birthday` / `anniversary` (`days_before`; birthday also reads `crm_customers.dob`; 29 Feb counts as 28 Feb in non-leap years), `first_order` (first order in the last 24 h), `lapsed` (`inactive_days`, exit condition: customer came back before sending -> `cancelled_exit_condition`). Once per `trigger_key` (year) and per `cooldown_days`. Excluded customers (no consent / blocked / no destination / cooldown) are recorded as `skipped` BEFORE scheduling. `delay_minutes`, fallback channel, evaluation every 15 min (+ `POST /marketing/automations/:id/run`).

## Jobs (plain timers, no queue)
| Timer | Every | Does |
|---|---|---|
| send | 30 s | start due scheduled campaigns, defer outside window, claim throttled batches (`throttle_per_minute`/2 per cycle per campaign), deliver, complete finished campaigns, automation messages |
| automations | 15 min | evaluate active automations |
| attribution | 60 min | refresh attribution of recent campaigns |
Manual: `POST /marketing/dispatch/run`.

## Endpoints (all under /api/v1)
| Method | Path | Permission | Body / query |
|---|---|---|---|
| GET | /marketing/settings | marketing.settings.view | |
| PATCH | /marketing/settings | marketing.settings.manage | window_start, window_end (HH:MM), blocked_dates[], freq_cap_count, freq_cap_hours, default_throttle_per_minute, attribution_window_days, consent_validity_months, channel_costs{sms,whatsapp,email,push}, unsubscribe_url_template, click_url_template (both contain `{token}`), token_ttl_days |
| GET | /marketing/send-windows | marketing.settings.view | |
| GET | /marketing/providers | marketing.provider.manage | (never returns credentials) |
| POST | /marketing/providers | marketing.provider.manage | channel, provider_code, display_name, sender_id?, credentials?, webhook_secret?, config?, credit_balance? |
| PATCH | /marketing/providers/:id | marketing.provider.manage | same optional |
| POST | /marketing/providers/:id/activate | marketing.provider.manage | |
| POST | /marketing/providers/:id/credit | marketing.provider.manage | amount |
| GET/POST | /marketing/templates | template.view / template.manage | POST: code, name, channel, message_class?, subject_ar/en?, body_ar/en? |
| GET/PATCH | /marketing/templates/:id | view / manage | PATCH: name, subject_*, body_*, is_active |
| POST | /marketing/templates/:id/preview | template.view | locale?, customer_name?, coupon_code? (returns rendered text, SMS segments, opt_out_present) |
| POST | /marketing/consents | consent.manage | customer_id, channels[], status? (granted/withdrawn), source, consent_text?, ip_address?, expires_at?, reason? |
| GET | /marketing/consents/:customerId | consent.view | current state per channel |
| GET | /marketing/consents/:customerId/history | consent.view | |
| DELETE | /marketing/consents/:customerId/:channel | consent.manage | query source?, reason? |
| POST | /marketing/suppressions | suppression.manage | identifier_type, identifier_value, channel?, reason?, note?, expires_at? |
| POST | /marketing/suppressions/import | suppression.manage | csv (identifier_type,identifier_value,channel,reason,note), source -> {added, rejected[]} (partial import) |
| GET | /marketing/suppressions | suppression.view | channel, reason, state, q, page, limit |
| GET | /marketing/suppressions/export | suppression.view | CSV |
| DELETE | /marketing/suppressions/:id | suppression.remove | body reason (>=10 chars) |
| POST | /marketing/campaigns | campaign.create | name, channel, fallback_channel?, audience_type, audience_config{segment_id / rules / occasion_type,days / days}, template_id, locale?, scheduled_at?, throttle_per_minute?, send_window_policy?, coupon_code?, link_url?, control_group_pct?, attribution_window_days?, budget_limit? |
| GET | /marketing/campaigns, /marketing/campaigns/:id | campaign.view | status, channel, q, page, limit |
| PATCH / DELETE | /marketing/campaigns/:id | campaign.create | draft only |
| POST | /marketing/campaigns/:id/preview | campaign.create | recipients, exclusions, cost, credit, budget, window |
| POST | /marketing/campaigns/:id/launch | campaign.launch | header `Idempotency-Key` (8-100) |
| POST | /marketing/campaigns/:id/schedule | campaign.launch | scheduled_at, send_window_policy? |
| GET | /marketing/campaigns/:id/schedule-preview | campaign.launch | query scheduled_at |
| POST | /marketing/campaigns/:id/pause, /resume | campaign.launch | |
| POST | /marketing/campaigns/:id/cancel | campaign.cancel | reason |
| GET | /marketing/campaigns/:id/messages | campaign.view | status, customer_id, page, limit |
| GET | /marketing/campaigns/:id/performance | analytics.view | cost/margin/ROI only with analytics.view_margin |
| GET | /marketing/campaigns/:id/attributions | analytics.view_margin | page, limit |
| POST | /marketing/campaigns/:id/recompute-attribution | analytics.view_margin | attribution_window_days? |
| GET | /marketing/reports/roi | analytics.view_margin | from, to, channel |
| POST | /marketing/dispatch/run | campaign.launch | run one send cycle now |
| GET/POST | /marketing/automations | automation.view / manage | POST: name, trigger_type, trigger_config{days_before,inactive_days}, channel, fallback_channel?, template_id, locale?, delay_minutes?, cooldown_days?, coupon_code?, link_url? |
| GET/PATCH | /marketing/automations/:id | view / manage | |
| PATCH | /marketing/automations/:id/activate | automation.activate | active |
| GET | /marketing/automations/:id/enrollments | automation.view | state, page, limit |
| POST | /marketing/automations/:id/simulate | automation.manage | wouldEnrollCount, no writes |
| POST | /marketing/automations/:id/run | automation.activate | evaluate now |
| POST/GET/PATCH | /marketing/budgets, /marketing/budgets/:id | budget.manage | channel?, period_month YYYY-MM, limit_amount |
| GET | /marketing/spend-report | budget.manage | from, to |
| POST | /marketing/webhooks/:channel/:provider | provider secret (header `x-webhook-secret`) | `{events:[{provider_message_id,event(delivered/failed/bounced/opened/clicked/unsubscribed),error_code?,hard?}], inbound:[{from,body}]}` |
| GET / POST | /public/unsubscribe/:token | none | POST: channels[]? (default all) |
| GET | /public/marketing/c/:token | none | 302 to the message link, records click |

56 routes in total.

## Error codes
`MISSING_OPT_OUT`, `AUDIENCE_EMPTY`, `BUDGET_EXCEEDED`, `INSUFFICIENT_SMS_CREDIT` (and `_WHATSAPP_`, `_EMAIL_`, `_PUSH_`), `OUTSIDE_SEND_WINDOW`, `IDEMPOTENCY_KEY_INVALID` (400), `IDEMPOTENCY_KEY_REUSED` (409), `MKT_CAMPAIGN_NOT_LAUNCHABLE` / `_NOT_EDITABLE` / `_NOT_RUNNING` / `_NOT_PAUSED` / `_NOT_CANCELLABLE` (409), `MKT_NO_ACTIVE_PROVIDER`, `MKT_TEMPLATE_UNKNOWN_VARIABLE`, `MKT_TEMPLATE_CHANNEL_MISMATCH`, `MKT_TEMPLATE_INACTIVE`, `MKT_AUDIENCE_INVALID`, `MKT_AUDIENCE_UNAVAILABLE`, `CONSENT_SOURCE_REQUIRED`, `REASON_REQUIRED`, `MKT_SUPPRESSION_EXISTS` (409), `MKT_SUPPRESSION_INVALID`, `TOKEN_EXPIRED` (410), `UNSUBSCRIBE_TOKEN_NOT_FOUND` (404), `INVALID_SIGNATURE` (401), `MKT_SECRET_KEY_MISSING`, `MKT_PROVIDER_NOT_IMPLEMENTED`, `MKT_WINDOW_INVALID`, `MKT_CAMPAIGN_NOT_STARTED`, `MKT_BUDGET_EXISTS`. Message statuses: `queued, sending, sent, delivered, failed, invalid_destination, suppressed_no_consent, suppressed_blocklist, suppressed_frequency_cap, control_holdout, cancelled, cancelled_exit_condition`.

## Known gaps / decisions
- Not built (outside the brief's scope, still in SRS م-2): segment builder JSONB + materialized views (CRM manual segments are reused instead), A/B experiments (FR-007), landing pages and tracking-link stats (FR-015, only the click redirect exists), surveys, reputation/reviews, public listing sync, complaints, marketing calendar, device-token registry and in-app inbox, e-mail sending-domain verification, template provider approval flow (`approval_status`), country compliance packs (one global window instead), inbound inbox for WhatsApp replies (only STOP keyword handled), audit_log entries (the module has no audit table; `created_by/updated_by/lifted_by/recorded_by` columns carry the actor).
- COGS/margin/ROI need INV wiring (see above); partial refunds do not reduce attributed revenue, only whole refunded invoices are reversed.
- Webhook payloads must be pre-normalized (`forbidNonWhitelisted` would reject vendor shapes); the endpoint takes a raw JSON object and ignores unknown keys. No HMAC verification: shared-secret header only.
- No tenant/RLS/BullMQ/Redis by design (single restaurant). Throttle is approximate (batch per 30 s cycle).
- Time zone: one restaurant time zone (`restaurants.timezone`), used for quiet hours, birthdays and budget months.
- Consent expiry (`consent_validity_months`) applies only to consents recorded after the setting is turned on.
