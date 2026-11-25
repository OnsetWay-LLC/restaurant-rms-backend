# N2_GEO_MKT - geo-proximity marketing (wave 3) + G1_WALLET_GEO (wave 5, section 10)

STATUS: written WITHOUT `npm run build` / `lint` / a live run (no npm, no network). What WAS checked here:
* a `tsc` pass with `declare module '*'` shims for Nest/class-validator (catches syntax, unused locals, null-safety of our own code, not Nest decorator typing);
* the pure parts were compiled to JS and RUN: ticket signing, haversine, vCard folding, ZIP + PNG writers (`unzip -t` and `file` accept them), Apple pass build and a real `openssl smime` signature (verified), Google Wallet RS256 JWT (verified with the public key), the Twilio and Meta adapters against a fake HTTP client (success, auth, invalid number, STOP-at-carrier, rate limit, network error);
* the migration SQL (up, down, up again) and the report / frequency-cap SQL were run on a real PostgreSQL 16 with stub parent tables.
NOT checked: the knex builder chains and Nest wiring in the services (first `npm run build` may need small type fixes), and every real vendor call (no network, no accounts).

## 0. What the owner asked, and the honest limit

The restaurant wants to reach a customer by SMS / WhatsApp / phone when the customer is near the restaurant.

**The server cannot find a phone by itself.** A phone number gives no location. There are only three real ways, and all three are built:
1. **Wallet pass (no server call at all).** The customer opts in on the QR page and downloads an Apple Wallet / Google Wallet pass. The pass carries the branch coordinates and a relevance radius; the PHONE decides when to show it on the lock screen. The restaurant never learns the location. iOS decides the exact distance (the pass `maxDistance` is a hint, often a few hundred metres); Google Wallet uses its own radius.
2. **PWA / app geofence ping.** A web app or app that the customer installed (and gave location permission to) calls `POST /public/geo/ping` with its position when it is near. The server answers with the offer (the app shows it) and, if the app does not display it itself, also sends a WhatsApp / SMS (cooldown, daily caps, consent and quiet hours apply). Position is trusted as reported (can be faked, so the caps are what protect the budget).
3. **Plain campaigns** (existing marketing module) now have real SMS / WhatsApp senders (Twilio, Meta). These are NOT location based.

Not possible without a mobile app or the pass: sending an SMS "because the phone is near". Do not promise that to the owner.

## 1. Files (`src/modules/geo-marketing/`)
| File | Purpose |
|---|---|
| `geo-marketing.module.ts` | the module; imports Auth, Restaurant, Crm, Marketing, QrCore; registers the three adapters into marketing's `MessageProviderRegistry` on init |
| `geo.constants.ts`, `geo.types.ts`, `geo-util.ts` | purposes, result codes, row types; haversine, device token, signed tickets (HMAC), time helpers, vCard helpers |
| `geo-settings.service.ts` | settings (one row), branch fences, versioned consent texts |
| `geo-consent.service.ts` | phone verification (one-time code), subscribe, consent history, opt-out, erase, admin list |
| `geo-offers.service.ts` | offers CRUD + eligibility (dates, weekdays, time window, radius, branch) |
| `geo-ping.service.ts` | the geofence ping engine, caps, cooldowns, paid message fallback, simulate |
| `geo-delivery.service.ts` | sends one SMS/WhatsApp through the ACTIVE marketing provider row; builds the offer text with the opt-out link |
| `geo-wallet.service.ts` | vCard, Apple / Google pass data, download tickets, wallet configuration |
| `geo-webhooks.service.ts` | Twilio + Meta inbound/status webhooks: signature check, STOP handling, delivery receipts |
| `geo-public.service.ts` | the data the QR page / branch page / PWA need in one call |
| `geo-reports.service.ts`, `geo-jobs.service.ts`, `geo-admin.service.ts`, `geo-rate-limiter.service.ts` | report, hourly cleanup, staff helpers, in-memory limiter |
| `geo-public.controller.ts`, `geo-qr.controller.ts`, `geo-webhooks.controller.ts`, `geo-admin.controller.ts` | controllers |
| `providers/message-adapters.ts` | `TwilioMessageProvider` (sms + whatsapp), `MetaWhatsAppProvider` (implement marketing's `MessageProvider`) |
| `providers/wallet-providers.ts` | `ApplePassProvider` / `GooglePassProvider` interfaces; mock + real implementations |
| `providers/pass-files.ts`, `providers/geo-http.ts` | CRC32 / ZIP / PNG writers (no npm package), `fetch` wrapper |
| `dto/geo.dto.ts` | validation |

Outside the folder (NEW): migration `src/database/migrations/20261109110000_geo_marketing.ts`, seed `src/database/seeds/085_geo_marketing_permissions.ts`.
EDITED (two one-line additive edits, originals in `/tmp/orig_N2_GEO_MKT/`): `src/app.module.ts` (import + `GeoMarketingModule`), `src/main.ts` (`NestFactory.create(AppModule, { rawBody: true })`, needed to verify Meta webhook signatures; harmless otherwise, N1_PAY needs the same for Stripe).
No marketing / CRM / POS / QR file was touched.

## 2. Integration with what exists

* **QR scan flow**: `GET /public/qr/s/:session/geo` and `POST /public/qr/s/:session/geo/subscribe` use the same table-session token as the other `/public/qr/s/:session/...` routes (additive). The branch comes from the TABLE, so a guest cannot opt in for another branch. A poster or website without a table uses `/public/geo/branches/:code` + `/public/geo/subscribe`. The QR page frontend renders the "get our offers" card; nothing in POS/QR code must change.
* **Consents (marketing)**: every channel grant is written to the geo history (`mkt_geo_consents`, with the wording VERSION and hash, ip, user agent) AND, when the person is a CRM customer, to the existing append-only `mkt_consents` (source `qr_scan` / `pwa`). So campaigns, audiences (`all_consented`), the delivery re-check and the suppression list work with no change. `data_processing` consent is required to create a NEW CRM customer from a scan (the CRM file is not created without it). The CRM data-processing consent is still NOT used as marketing consent (BR-MKT-03).
* **Only a VERIFIED phone is linked to a CRM customer.** Otherwise anybody could "consent" for somebody else's number. Phone ownership is proven with a 6-digit code sent by the active SMS/WhatsApp provider (`POST /public/geo/phone/request` then `/verify` returns a 15-minute `phone_proof`). `require_phone_verification` (default true) can be turned off for tests; then the phone is stored unverified, is never linked to a customer and gets no paid messages.
* **Opt-out / STOP**: (a) reply STOP / إلغاء / ايقاف / END / QUIT on the channel -> phone suppression (shared list) + consent withdrawn for that channel (geo and marketing); "STOP ALL" / "إلغاء الكل" -> everything including location offers and wallet; (b) the link in every geo message `.../geo/optout/{ticket}` (signed, 1 year) -> `GET` shows state, `POST` withdraws all or chosen channels; (c) the existing `/public/unsubscribe/:token` still works for campaign messages; (d) staff can withdraw or erase a subscriber. A carrier-level STOP (Twilio error 21610 / Meta block) also withdraws.
* **Campaigns**: `twilio_sms`, `twilio_whatsapp`, `meta_whatsapp` appear in `GET /marketing/providers` `known_providers`. Create a row with `POST /marketing/providers` and activate it: campaigns, automations AND geo offers then send through it. Nothing is active by default (the `log` provider stays active until replaced), so nothing real is sent before the owner configures it.
* **Frequency cap / quiet hours / suppression**: the paid geo message obeys the marketing settings (allowed window in the restaurant time zone, `freq_cap_count` per `freq_cap_hours` counting campaign messages AND geo messages, suppression list, consent re-check).
* **Delivery receipts**: the Twilio status callback and Meta statuses update both `mkt_geo_deliveries` and campaign `mkt_messages` (by `provider_message_id`).

## 3. What the owner must supply (nothing is enabled until then)

| Item | Where | Notes |
|---|---|---|
| `MKT_SECRET_KEY` env (16+ chars) | server env | already needed by marketing; also signs the download / opt-out tickets and encrypts wallet secrets. Without it tickets die on restart and credentials cannot be stored |
| Twilio account SID + auth token, sender (or messaging service), for WhatsApp an approved sender | `POST /marketing/providers` `{channel:"sms", provider_code:"twilio_sms", display_name, sender_id:"+1...", credentials:"{\"account_sid\":\"AC..\",\"auth_token\":\"..\"}", config:{"status_callback_url":"https://API/api/v1/public/geo/webhooks/twilio/sms/status"}}` then `POST /marketing/providers/:id/activate`. In the Twilio console set the inbound webhook to `.../twilio/sms/inbound` (and the WhatsApp ones) | Twilio signs with the auth token; the exact public URL must match `public_base_url` (settings) |
| Meta WhatsApp Cloud | `provider_code:"meta_whatsapp"`, credentials `{"access_token","app_secret","verify_token"}`, config `{"phone_number_id","template_name","template_language":"ar"}` | business-initiated messages NEED an approved template with ONE body variable; without `template_name` only free text inside the 24 h window is delivered. Webhook URL `.../public/geo/webhooks/meta-whatsapp`, verify token = the one in credentials |
| `public_base_url` | `PATCH /marketing/geo/settings` | e.g. `https://api.restaurant.com` (no trailing path); required for Twilio signature checks |
| Apple: Pass Type ID + certificate | `PUT /marketing/geo/wallet/apple` (G1: PEMs are parsed and checked on save; verify with `GET /marketing/geo/wallet/readiness`) | Apple Developer account ($99/yr): create a Pass Type ID, export its certificate and key as PEM, download the Apple WWDR intermediate certificate (PEM). Needs the `openssl` binary on the server |
| Google: issuer id + service account | `PUT /marketing/geo/wallet/google` | Google Wallet API console: issuer account, service account JSON (email + private key PEM). Passes are "under review" until Google approves the issuer (demo mode shows them to test users only) |
| Pass art | `PUT /marketing/geo/wallet/assets/:kind` | logo / icon / strip PNG (G1). Without uploads the passes use a plain block in `pass_brand_color` |

## 4. Endpoints (prefix `/api/v1`) - 47

### Public (no JWT)
| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/public/geo/consent-texts` | | current wording of every purpose (version, ar, en) |
| GET | `/public/geo/branches/:code` | `?locale=` , optional `Authorization: Bearer geo_...` | branch, best current offer, texts, `phone_verification_required`, `vcard_url`, my subscription |
| GET | `/public/geo/branches/:code/contact.vcf` | | the contact card file (vCard 3.0 with GEO) |
| POST | `/public/geo/phone/request` | `{phone, channel?:"sms"\|"whatsapp", locale?}` | sends the code; 3 per phone / 10 min |
| POST | `/public/geo/phone/verify` | `{phone, code}` | `{phone, proof, expires_in_seconds}` |
| POST | `/public/geo/subscribe` | `{branch_code, consents:[{purpose,version}], name?, phone?, phone_proof?, email?, locale?}` | creates the subscription; returns the device token ONCE |
| GET | `/public/geo/me` | Bearer | my consents |
| PATCH | `/public/geo/me/consents` | `{grant?:[{purpose,version}], withdraw?:[purpose]}` | |
| DELETE | `/public/geo/me` | Bearer | erase (right to be forgotten) |
| GET | `/public/geo/me/wallet-links` | `?offer_id=` | fresh download links (15 min) |
| POST | `/public/geo/ping` | `{latitude, longitude, accuracy_m?, client_displays_offer?}` + Bearer | the geofence ping |
| GET | `/public/geo/wallet/apple/:ticket` | | the `.pkpass` file |
| GET | `/public/geo/wallet/google/:ticket` | | `{save_url, mode}` |
| GET / POST | `/public/geo/optout/:ticket` | POST `{scope?:"all"\|"channels", channels?}` | |
| GET | `/public/qr/s/:session/geo` | `?locale=` | QR page card data |
| POST | `/public/qr/s/:session/geo/subscribe` | same as subscribe without `branch_code` | |
| POST | `/public/geo/webhooks/twilio/:channel/inbound` and `/status` | form data, header `X-Twilio-Signature` | `channel` = sms \| whatsapp |
| GET / POST | `/public/geo/webhooks/meta-whatsapp` | GET handshake; POST header `X-Hub-Signature-256` | needs `rawBody` |

### Staff (JWT)
| Method | Path | Permission |
|---|---|---|
| GET / PATCH | `/marketing/geo/settings` | view / manage |
| GET | `/marketing/geo/fences` ; PUT `/fences/:branchId` | view ; manage |
| GET / POST | `/marketing/geo/consent-texts` (`?purpose=`) | view ; manage (a new version, old ones stay) |
| GET / POST | `/marketing/geo/offers` ; GET / PATCH / DELETE `/offers/:id` ; POST `/offers/:id/activate` | view ; manage |
| POST | `/marketing/geo/simulate` `{branch_id, distance_m}` | view |
| GET | `/marketing/geo/wallet` ; PUT `/wallet/apple` ; PUT `/wallet/google` ; GET `/wallet/preview/:kind?branch_id=&offer_id=` | view ; manage ; manage ; view |
| GET | `/marketing/geo/providers` ; POST `/providers/test` `{channel,to,text?}` | `marketing.provider.manage` |
| GET | `/marketing/geo/subscribers` (`q,purpose,page,limit`) ; GET `/subscribers/:id` ; POST `/subscribers/:id/withdraw` `{reason}` ; DELETE `/subscribers/:id` | `marketing.geo.subscribers` |
| GET | `/marketing/geo/report` (`from,to,branch_id,offer_id`) ; GET `/pings` | view |
| POST | `/marketing/geo/jobs/cleanup` | manage |

Permissions (seed 085): `marketing.geo.view`, `marketing.geo.manage`, `marketing.geo.subscribers`. OWNER and GM all; BRANCH_MANAGER view + subscribers; SHIFT_SUPERVISOR, accountants, CFO, AUDITOR view.

## 5. Behaviour and decisions

* **Purposes** (separate consent each, with versioned wording): `data_processing`, `marketing_sms`, `marketing_whatsapp`, `marketing_email`, `marketing_push`, `location_offers`, `wallet_pass`. Publishing a new text bumps the version; a client that sends an old version gets `409 GEO_CONSENT_TEXT_CHANGED` with the current text. Default Arabic + English texts are seeded as version 1: **have a lawyer review them** (local personal-data law).
* **Consent history is append-only** (DB trigger), like `mkt_consents`. Erase keeps the evidence rows (no name/phone in them) and deletes the rest.
* **Privacy**: a ping stores only the distance, accuracy and result - never the coordinates. Pings are deleted after `ping_retention_days` (default 30) by the hourly job. Phones are masked in staff lists. Sign-up never creates a customer without `data_processing` consent.
* **Ping order**: feature on? -> location consent? -> min interval (`min_ping_interval_seconds`, default 60) -> accuracy (`min_accuracy_m`, default 150) -> nearest ACTIVE fence within its radius -> quiet hours (marketing window) -> eligible offers -> (under a per-subscriber advisory lock) daily cap (`daily_cap_per_subscriber`, default 1) -> subscriber cooldown (`subscriber_cooldown_minutes`, default 120) -> per-offer cooldown (offer value or `offer_cooldown_minutes`, default 720) -> offer event written. Results: `offer, throttled, low_accuracy, outside_radius, quiet_hours, no_offer, cooldown, daily_cap` (HTTP 200 with `result`; `retry_after_seconds` when known). Errors: `403 GEO_DISABLED`, `403 GEO_LOCATION_CONSENT_REQUIRED`, `401 GEO_TOKEN_INVALID`.
* **Paid message**: only when `client_displays_offer` is not true, the offer's `channels` include `whatsapp`/`sms`, the person has a verified phone linked to a CRM customer, geo + marketing consent for that channel, no suppression, an active provider, the daily paid cap (`daily_cap_paid_messages`, default 200) and the marketing frequency cap allow it. ONE paid message per offer event; channels are tried in `paid_channel_order` (default whatsapp then sms) until one is accepted.
* **Fences**: a branch is OFF until `PUT /marketing/geo/fences/:branchId {is_active:true}`; coordinates default to `branches.latitude/longitude` (from the delivery master) and can be overridden. Fence radius is the outer gate; an offer `radius_m` can only narrow it.
* **Offers**: OFF until activated. Fields: ar/en title and body, optional coupon code, link, branch, validity dates, weekdays (0 = Sunday), time window (restaurant time zone), radius, priority (lower first), cooldown, `channels` (`inline` = returned to the PWA, `wallet` = may be put on a pass, `whatsapp`, `sms`). A `wallet`-only offer is never pushed by a ping.
* **Passes**: serial per issue is logged in `mkt_geo_passes`. Pass = coupon style, QR barcode with the coupon code (or the serial), branch location with `relevantText`, `maxDistance` = min(fence radius, offer radius), expiry = min(offer end, now + `pass_validity_days`). Download needs a 15-minute signed ticket and an active `wallet_pass` consent (re-checked on download). Without real configuration nothing real is served: `wallet_mock_enabled` (default false) decides whether the unsigned MOCK pass (structurally complete, iOS rejects it) is served for testing; the admin preview always works.
* **Apple signing** uses `openssl smime -sign` through `execFile` (no shell, key in a 0700 temp folder deleted immediately, passphrase via env var). No npm package.
* **Provider test / OTP with the log provider**: when the active provider is `log`, nothing is sent; the text (including a verification code!) is written to `mkt_message_log` with no message id. That is for development only. In production configure a real provider before turning `enabled` on.
* `GEO_OTP_FIXED_CODE=123456` env fixes the verification code when `NODE_ENV` is not `production`.

## 6. Error codes (all `{code,message}`)
`GEO_DISABLED` 403, `GEO_LOCATION_CONSENT_REQUIRED` 403, `GEO_TOKEN_INVALID` 401, `GEO_RATE_LIMITED` 429, `GEO_BRANCH_NOT_FOUND` 404, `GEO_BRANCH_REQUIRED` 422, `GEO_NO_CONSENT` 422, `GEO_CONSENT_INVALID` 422, `GEO_CONSENT_TEXT_CHANGED` 409 (`purpose`, `current`), `GEO_PHONE_REQUIRED` 422, `GEO_EMAIL_REQUIRED` 422, `GEO_PHONE_NOT_VERIFIED` 422, `GEO_DATA_CONSENT_REQUIRED` 422, `GEO_CUSTOMER_BLOCKED` 403, `GEO_CODE_INVALID` 422, `GEO_CODE_LOCKED` 429, `GEO_CODE_SEND_FAILED` 422, `GEO_LINK_EXPIRED` 401, `GEO_WALLET_CONSENT_REQUIRED` 401, `GEO_WALLET_NOT_CONFIGURED` 503, `GEO_WALLET_CONFIG_INCOMPLETE` 422, `GEO_WALLET_KIND_INVALID` 400, `MKT_SECRET_KEY_MISSING` 422, `GEO_OFFER_NOT_FOUND` 404, `GEO_OFFER_CODE_EXISTS` 409, `GEO_OFFER_DATES_INVALID` 422, `GEO_OFFER_TIME_WINDOW_INVALID` 422, `GEO_OFFER_EXPIRED` 422, `GEO_OFFER_IN_USE` 409, `GEO_COORDINATES_INCOMPLETE` 409, `GEO_BRANCH_NO_COORDINATES` 409, `GEO_SUBSCRIBER_NOT_FOUND` 404, `GEO_PURPOSE_INVALID` 400, `GEO_PROVIDER_AUTH` 422, `GEO_PUBLIC_URL_MISSING` 503, `GEO_RAW_BODY_UNAVAILABLE` 503, `GEO_VERIFY_FAILED` 403, `INVALID_SIGNATURE` 401, `UNSUBSCRIBE_TOKEN_NOT_FOUND` 404, `CRM_INVALID_PHONE` 422 (from CRM), `MKT_CHANNEL_INVALID` 400.
Delivery `error_code` values stored on geo deliveries: `GEO_NO_ACTIVE_PROVIDER`, `PROVIDER_NOT_CONFIGURED`, `PROVIDER_AUTH`, `PROVIDER_TIMEOUT`, `PROVIDER_NETWORK_ERROR`, `invalid_number`, `RECIPIENT_OPTED_OUT`, `TWILIO_<code>`, `META_<code>`, `HTTP_<status>`, `STALE_PENDING`.

## 7. Jobs
`GeoJobsService`, hourly `setInterval` (unref'd, off with `MKT_JOBS_DISABLED=1`): detach and delete pings older than `ping_retention_days`, delete phone codes older than 1 day, close `pending` paid deliveries older than 10 min (`STALE_PENDING`), sweep the limiter. Manual: `POST /marketing/geo/jobs/cleanup`. No sending job: geo messages are sent inside the ping request.

## 8. Tables (migration 20261109110000)
`mkt_geo_settings, mkt_geo_fences, mkt_geo_consent_texts (7 default texts v1), mkt_geo_subscribers, mkt_geo_consents (append-only), mkt_geo_offers, mkt_geo_pings, mkt_geo_deliveries, mkt_geo_phone_codes, mkt_geo_wallet_config, mkt_geo_passes`. The migration also grants USAGE on the identity sequence of `mkt_geo_consents` to the runtime roles (same pattern as 20261103130000). Down drops everything.

## 9. Known gaps (honest list)
1. Not compiled, linted or run against a real database / vendors (see top). Vendor payload shapes (Twilio, Meta, Google Wallet OfferClass/OfferObject, Apple pass.json keys) are written from documentation memory: verify each against the live sandbox first. The Google class is sent inline in the JWT with `reviewStatus UNDER_REVIEW`.
2. ~~Wallet passes are static~~ SOLVED in G1 (section 10): Apple update web service, Google PATCH, void endpoints.
3. ~~Pass art is a generated solid colour~~ SOLVED in G1: logo / icon / strip PNG upload (a colour block is still the fallback).
4. Position in a ping is self-reported (spoofable); only the caps limit abuse. No device attestation. No server-side "is this phone near" without the device reporting.
5. Geo SMS/WhatsApp messages do not draw down `mkt_provider_configs.credit_balance` nor the monthly `mkt_budgets`; the daily paid cap and the estimated cost in the report are the guard.
6. Meta business-initiated messages need an approved template; template approval is not managed here. Twilio WhatsApp likewise needs a Content Template (`content_sid`).
7. E-mail consent is recorded but the e-mail address is NOT verified and there is no e-mail sender (marketing has only the log provider for e-mail). `marketing_push` consent is recorded for the PWA/app, but there is no Web Push sender (QR module has the disabled-by-default one).
8. A reply "START" is ignored: opting in again needs the QR page (explicit consent with the current text).
9. No inbox for customer replies other than STOP words.
10. Rate limits are in-memory per process.
11. Offer redemption / revenue attribution for geo offers is not built: the coupon code is shown; attribute through the PRM coupon + the existing campaign attribution by creating a coupon with the same code.
12. `rawBody: true` in `main.ts` must stay if Meta webhooks are used. Verify that the `useBodyParser('json', { limit })` call keeps `req.rawBody`; if not, the Meta POST answers `503 GEO_RAW_BODY_UNAVAILABLE` (fails closed).

## 10. G1_WALLET_GEO (wave 5): finishing the wallet side

STATUS: same limits as the top of this file. NEW in this round, checked here: `tsc` pass with shims (clean for all geo files), migration up / down / up and the new SQL on PostgreSQL 16, and ~90 runtime assertions (real `openssl` signing and verification of a `.pkpass`, X.509 / key parsing with generated certificates, Google OAuth + REST client against a fake HTTP client, the Apple web service flow, pass sync, SMS / WhatsApp settings validation, readiness) with a recording fake of the knex chain. NOT checked: `npm run build` / `lint` (no npm), the Nest wiring at runtime (decorators, DI), a real iPhone, Apple, Google, Twilio or Meta.

### 10.1 What was added
| Area | Behaviour |
|---|---|
| (a) Artwork | `PUT /marketing/geo/wallet/assets/:kind` (`logo` / `icon` / `strip`, multipart field `file`, PNG, max 1 MB). Stored with the shared public-uploads helper (`uploads/geo/wallet/<uuid>.png`, served at `/uploads/...`), row in `mkt_geo_wallet_assets`. Apple: the icon becomes `icon.png / @2x / @3x`, the logo `logo.png / @2x`, the strip `strip.png / @2x` (the same bytes for every scale: the server has no image library and does NOT resize, upload at the recommended size: icon 87x87, logo 320x100, strip 750x288). Google: `titleImage` = logo (icon if no logo), `heroImage` = strip; they need an **https** `public_base_url` (Google fetches them). Missing art falls back to the old brand-colour block. Upload / delete / branding settings change refresh every issued pass. |
| (b) Apple update web service | `webServiceURL = <public_base_url>/api/v1/public/geo/pkws` and `authenticationToken` are written into every pass (only when `public_base_url` is **https**; iOS refuses otherwise). Routes (Apple PassKit spec): `POST v1/devices/:dev/registrations/:passTypeId/:serial` (201 new / 200 known / 401), `DELETE` the same (200), `GET v1/devices/:dev/registrations/:passTypeId?passesUpdatedSince=` (200 `{serialNumbers,lastUpdated}` / 204), `GET v1/passes/:passTypeId/:serial` (200 pkpass with `Last-Modified`, 304 on `If-Modified-Since`), `POST v1/log`. The token is `HMAC(MKT_SECRET_KEY, serial)` (nothing stored; rotating the key stops updates of passes already installed). **No APNs**: iOS pulls when the customer opens the pass / pulls to refresh the back of the pass / opens Wallet; the device push token is stored (cleared on erase) for a future push sender. The "latest pass" is rebuilt from the CURRENT offer, branch, branding and artwork. |
| Pass lifecycle | `mkt_geo_passes` now has `status` (`active` / `voided`), `void_reason` (`admin`, `offer_inactive`, `consent_withdrawn`, `erased`, `branch_inactive`), `version`, `updated_at`. Offer edited -> expiry recomputed, Apple passes marked changed, Google PATCHed. Offer switched OFF -> its passes are voided (`offer_inactive`); switched ON -> those (only those) are restored. Wallet consent withdrawn (customer, STOP ALL, staff) -> that person's passes are voided; erase -> voided too (rows are kept, a serial is no personal data; push tokens wiped; the old code DELETED the pass rows). Apple voided = `"voided": true` in the next pass the phone downloads. Google voided = object `state: INACTIVE`. `GET /passes`, `POST /passes/:id/void`, `/reactivate`, `POST /passes/void` (bulk by offer and/or subscriber), `POST /passes/refresh`. A pass voided for `consent_withdrawn` / `erased` cannot be reactivated (409). |
| (c) Google | `providers/google-wallet-api.ts`: OAuth service-account JWT-bearer (cached ~1 h) and REST: PATCH `offerObject`, PATCH-or-insert `offerClass`, GET `offerClass` (readiness). On an offer change the class is upserted once and every real Google object of the offer PATCHed with the new text, barcode, locations, expiry and state. `404` on an object = the customer never tapped "Save" -> `google_sync_status = skipped`. Pushes run in the background (the offer PATCH / activate response has `pass_sync.google = "queued"`); failures are stored on the pass row (`google_sync_status = failed`, `google_sync_error`) and retried by the hourly job; `POST /passes/refresh?wait=true` waits. Max 2000 objects per run. |
| (d) Readiness | `GET /marketing/geo/wallet/readiness[?live=true]` -> `{apple, google}`, each `{enabled, ready, items:[{key,status,blocking,message_en,message_ar,detail}]}`. Apple: Pass Type ID / Team ID format, certificate parse + validity (expired = fail, < 30 days = warn), key parse (passphrase), key matches certificate, Pass Type ID and Team ID match the certificate (UID / CN / OU), WWDR present + validity + is the issuer, `openssl` available, a sample manifest is signed AND verified, https web service, `MKT_SECRET_KEY`, artwork. Google: issuer id (digits), service-account e-mail, RSA key parse, a sample save-JWT is signed and verified with the public key, origins, https logo URL, and with `?live=true` a real OAuth token + `offerClass` list (403 = service account not added to the issuer). Statuses: `pass`, `warn`, `fail`, `skip`, `info`; `ready = enabled and no blocking fail`. |
| (e) Settings screens | Wallet: `GET /marketing/geo/wallet` now also returns `secrets` (`{set, hint}` per secret field, never the value) and a certificate summary (CN, Pass Type ID, Team, expiry, days left, fingerprint); `PUT wallet/apple|google` now parses and cross-checks on save (422 `GEO_WALLET_CONFIG_INVALID` with `errors[]` per field, en + ar; literal `\n` in pasted keys is repaired). SMS / WhatsApp: `GET /marketing/geo/messaging` (3 providers x status `not_configured / incomplete / ready / active`, masked credentials, missing fields, webhook URLs to paste into Twilio / Meta, which channel really delivers), `PUT messaging/:providerCode` (per-provider validation: Twilio SID / token / From number or messaging service, Meta token / app secret / verify token / phone number id / template; empty or masked secret = keep; `activate:true` makes it the active provider of its channel; an active provider cannot be saved incomplete), `POST messaging/:providerCode/deactivate` (back to the `log` provider), `POST messaging/:providerCode/test {to,text?}` (sends through THAT provider even if not active, returns the outcome, logs it with the number masked; 5 per minute per user), `GET test-sends`. They write the same `mkt_provider_configs` rows as `/marketing/providers`, so the two APIs agree. |
| (f) Landing flow + readiness | Table QR flow, all on the table-session token: `GET /public/qr/s/:s/geo` (texts, offer, `phone_verification_required`, new `capabilities {wallet.apple/google = real/mock/null, otp_deliverable}`) -> `POST .../geo/phone/request` -> `POST .../geo/phone/verify` (proof) -> `POST .../geo/subscribe` (returns `downloads`) -> `GET .../geo/wallet-links` (fresh links with the device token). `GET /marketing/geo/readiness`: five groups (feature / server / messaging / wallet / QR flow), `ready`, `level` (`ready`, `ready_with_warnings`, `not_ready`), three flags (`ready_for_subscription`, `ready_for_wallet_passes`, `ready_for_paid_messages`), `next_steps` (the blocking failures as a to-do list) and the bilingual `explanation` of how "phone near the restaurant" really works. |
| (g) E-mail | Recorded only, as before: consent is stored, the address is not verified, there is no e-mail sender. Stated in the readiness report. |

### 10.2 New endpoints (23), prefix `/api/v1`
Public (no JWT):
| Method | Path | Notes |
|---|---|---|
| POST | `/public/geo/pkws/v1/devices/:deviceId/registrations/:passTypeId/:serial` | body `{pushToken?}`, header `Authorization: ApplePass <token>`; 201 / 200 / 401 `GEO_PASS_AUTH` / 404 |
| DELETE | same path | 200 |
| GET | `/public/geo/pkws/v1/devices/:deviceId/registrations/:passTypeId?passesUpdatedSince=` | 200 / 204 |
| GET | `/public/geo/pkws/v1/passes/:passTypeId/:serial` | pkpass, `Last-Modified`, 304; 503 `GEO_WALLET_NOT_CONFIGURED` if the certificate was removed |
| POST | `/public/geo/pkws/v1/log` | `{logs:[string]}` (max 50) |
| POST | `/public/qr/s/:session/geo/phone/request` and `/verify` | same bodies as `/public/geo/phone/*`, plus the table-session limiter |
| GET | `/public/qr/s/:session/geo/wallet-links` | `?offer_id=`, `Authorization: Bearer geo_...` |

Staff (JWT):
| Method | Path | Permission |
|---|---|---|
| GET | `/marketing/geo/readiness` | `marketing.geo.view` |
| GET | `/marketing/geo/wallet/readiness` (`?live=true`) | `marketing.geo.manage` |
| GET / PUT / DELETE | `/marketing/geo/wallet/assets` ; `/wallet/assets/:kind` | view ; manage ; manage |
| GET | `/marketing/geo/passes` (`platform,status,offer_id,page,limit`) | `marketing.geo.passes` (new) |
| POST | `/marketing/geo/passes/:id/void` ; `/passes/:id/reactivate` ; `/passes/void` `{offer_id?,subscriber_id?,platform?}` ; `/passes/refresh?wait=` | `marketing.geo.passes` |
| GET | `/marketing/geo/messaging` ; `/test-sends` | `marketing.provider.manage` |
| PUT | `/marketing/geo/messaging/:providerCode` | `marketing.provider.manage` |
| POST | `/marketing/geo/messaging/:providerCode/deactivate` ; `/test` | `marketing.provider.manage` |

Changed existing responses (additive unless stated): `PATCH /marketing/geo/offers/:id` and `POST .../activate` return the offer plus `pass_sync` (`{apple_marked_for_update, google}` or `null`); `GET /marketing/geo/wallet` items gain `secrets`, `certificate`, `wwdr`; `GET /public/geo/branches/:code` and the QR page gain `capabilities`; `POST /marketing/geo/providers/test` now also writes the test log. **Stricter (BREAKING for junk input)**: `PUT /marketing/geo/wallet/apple|google` now rejects unreadable PEM, wrong Pass Type ID / Team ID / issuer / e-mail formats, a key that does not belong to the certificate, a non-RSA Google key and, when enabling, an expired certificate or a Pass Type ID / Team ID that differs from the certificate, with 422 `GEO_WALLET_CONFIG_INVALID`. Behaviour change: erasing a subscriber no longer deletes `mkt_geo_passes` rows, it voids them. PATCH `/marketing/geo/settings` of `pass_org_name / pass_description / pass_brand_color / pass_text_color` refreshes issued passes.

New permission (seed 097): `marketing.geo.passes` -> OWNER, GENERAL_MANAGER, BRANCH_MANAGER. Everything else reuses `marketing.geo.view / manage` and `marketing.provider.manage`.

### 10.3 Files (G1)
NEW in `src/modules/geo-marketing/`: `geo-pass-util.ts` (update token, PNG header reader), `geo-pass-events.service.ts` (consent -> pass revoke hook), `geo-wallet.constants.ts`, `geo-validation.ts`, `geo-wallet-assets.service.ts`, `geo-pass-sync.service.ts`, `geo-pkpass.service.ts`, `geo-pkpass.controller.ts`, `geo-wallet-readiness.service.ts`, `geo-readiness.service.ts`, `geo-messaging.service.ts`, `geo-wallet-admin.controller.ts`, `dto/geo-wallet.dto.ts`, `providers/pem-tools.ts`, `providers/google-wallet-api.ts`. Outside: migration `20261110100000_geo_wallet_completion.ts`, seed `097_geo_wallet_permissions.ts`. EDITED (originals in `/tmp/orig_G1/`, list in `EDITED_FILES.txt`): `geo-wallet.service.ts`, `providers/wallet-providers.ts`, `providers/geo-http.ts` (PATCH method), `geo-consent.service.ts`, `geo-delivery.service.ts` (`sendWithConfig`), `geo-admin.service.ts`, `geo-admin.controller.ts`, `geo-qr.controller.ts`, `geo-public.service.ts`, `geo-jobs.service.ts`, `geo-marketing.module.ts`, `geo.types.ts`, `geo-util.ts` (vCard `;` escape fix: the old `'\;'` was just `;`, her lint also flagged it), this file. No file outside the module was touched; `app.module.ts` needs no change.

### 10.4 Tables (migration 20261110100000)
`mkt_geo_wallet_assets`, `mkt_geo_pass_registrations`, `mkt_geo_pass_logs`, `mkt_geo_test_sends`, and new columns on `mkt_geo_passes` (`status, void_reason, voided_at, locale, pass_type_id, external_id, version, updated_at, google_sync_*`). uuid keys only, so no sequence grants. Existing pass rows become `active`, with no `pass_type_id`: **passes issued before this migration have no update token / web service and no Google `external_id` (it is derived from the serial when missing); they keep working but do not update.** Down drops all of it.

### 10.5 Jobs
The hourly `GeoJobsService.run()` also deletes pass logs older than 14 days, deletes device registrations of passes expired or voided more than 30 days ago, and retries Google syncs marked `failed`. Same switch (`MKT_JOBS_DISABLED=1`).

### 10.6 Error codes added
`GEO_WALLET_CONFIG_INVALID` 422 (`errors[].code`: `GEO_APPLE_PASS_TYPE_FORMAT, GEO_APPLE_TEAM_ID_FORMAT, GEO_PEM_INVALID, GEO_KEY_PASSPHRASE, GEO_KEY_CERT_MISMATCH, GEO_CERT_EXPIRED, GEO_PASS_TYPE_MISMATCH, GEO_TEAM_ID_MISMATCH, GEO_GOOGLE_ISSUER_FORMAT, GEO_GOOGLE_SA_FORMAT, GEO_GOOGLE_KEY_TYPE`), `GEO_ASSET_KIND_INVALID` 400, `GEO_ASSET_REQUIRED` 422, `GEO_ASSET_NOT_PNG` 422, `GEO_ASSET_SIZE_INVALID` 422, `IMAGE_TOO_LARGE` 422 (`max_bytes`), `GEO_ASSET_NOT_FOUND` 404, `GEO_PASS_NOT_FOUND` 404, `GEO_PASS_AUTH` 401, `GEO_PASS_CANNOT_REACTIVATE` 409, `GEO_OFFER_INACTIVE` 409, `GEO_VOID_FILTER_REQUIRED` 422, `GEO_PROVIDER_UNKNOWN` 404, `GEO_PROVIDER_NOT_CONFIGURED` 404, `GEO_MESSAGING_INVALID` 422 (`errors[]`: `GEO_MESSAGING_FORMAT, GEO_MESSAGING_UNKNOWN_KEY`), `GEO_MESSAGING_INCOMPLETE` 422 (`missing[]`). Existing: `MKT_SECRET_KEY_MISSING`, `MKT_PROVIDER_NOT_IMPLEMENTED`, `GEO_WALLET_NOT_CONFIGURED`.

### 10.7 How "phone near the restaurant" works (for the owner)
A phone number never reveals a location. (1) **Wallet pass**: after the QR scan + consent + (SMS / WhatsApp code) the customer adds the pass; the PHONE decides when to put it on the lock screen near the branch (the distance is chosen by iOS / Google Wallet; `maxDistance` is only a hint; iOS shows at most a few passes and may delay it). The server never learns the location and cannot trigger it. (2) **App / PWA ping**: only an app with the location permission can call `POST /public/geo/ping`; that is the only server-side location signal, and the only moment a WhatsApp / SMS can be sent "because the customer is near". Without one of the two, geo SMS is impossible.

### 10.8 Known gaps after G1 (honest)
1. NOT built, run or linted with `npm`; wiring (DI, decorators, multer, `@Res()` handlers) is unproven at runtime. Please run `npm run build`, `lint`, then the test plan `briefs/G1_WALLET_GEO_TESTPLAN.md` (section F is the iPhone / Google sandbox part).
2. Never tried against a real iPhone, Apple or Google. Vendor payloads (Apple `pass.json` keys, Google OfferClass / OfferObject PATCH bodies, `titleImage` / `heroImage`) are from documentation, and `reviewStatus: UNDER_REVIEW` is sent on class patches. The signature check uses `openssl smime -verify -noverify` (chain not validated).
3. No APNs push: Apple passes update only when the phone pulls (see above); there can be a delay of hours. A push sender needs an APNs key and HTTP/2; the stored push tokens make it a small add-on.
4. Images are not resized or validated for transparency; a wrong-sized upload is accepted within the ranges in `geo-wallet.constants.ts` (warnings are returned for small ones).
5. The Google class is shared by all customers of an offer, so its title uses the language of the pass that triggered the PATCH (Arabic or English); objects use each customer's language. The Google sync is in-process (not durable): a restart during a push leaves rows without a status; `POST /passes/refresh` repairs. 2000 objects max per run.
6. Pass update tokens depend on `MKT_SECRET_KEY`: changing it stops updates of installed passes. Passes issued before the migration cannot update.
7. Re-granting the wallet consent does not restore voided passes (the customer downloads a new one). Voided Apple passes only show as voided after the phone fetches the update.
8. The readiness report never calls Twilio or Meta (a test send does). Twilio / Meta template approval is not managed.
9. Existing lint findings in the owner's last run for this module that could not be matched to our line numbers: `geo-consent.service.ts` (`no-unsafe-assignment` near `updateConsents`) and `geo-ping.service.ts` (`no-unsafe-assignment`); the vCard `;` one was fixed.

