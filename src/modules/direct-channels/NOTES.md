# C1_DRC - direct channels (public customer API) + table service calls + reservations (first cut)

STATUS: written WITHOUT build / lint / run (no npm, no network). Only a syntax-level parse of every file was done (0 errors). Expect a few type fixes on the first `npm run build` (knex generic chains, `raw` results, the `as unknown as AuthenticatedUserContext` in the POS bridge). Test with `briefs/C1_DRC_TESTPLAN.md`.

## 1. Files (module folder `src/modules/direct-channels/`)
| File | Purpose |
|---|---|
| `direct-channels.module.ts` | the module; imports Auth, Crm, Loyalty, Menu, Promotions, Pos, QrCore, Qr. Two `useClass` lines choose the OTP provider and the payment gateway |
| `drc.constants.ts`, `drc.types.ts` | helpers (sha256, tokens, `money()` = 3 decimals half-up written with 4, sliding limiter), shared types |
| `providers/drc-providers.ts` | `OtpProvider` (default `MockOtpProvider`), `PaymentGateway` (default `MockPaymentGateway`) |
| `drc-settings.service.ts` | per-branch online settings (defaults when no row: online OFF) |
| `drc-auth.service.ts`, `drc-session.guard.ts` | OTP login, guest session, refresh, logout, `DrcSessionGuard` (guest or customer) / `DrcCustomerGuard` |
| `drc-menu.service.ts` | public branch menu + PUBLISHED branding + SEO + JSON-LD + allergen notice; SEO admin |
| `drc-coverage.service.ts` | coverage check, nearest branch, pickup fallback (reads `dlv_zones` + delivery geometry helpers) |
| `drc-cart.service.ts` | cart + the server-side quote (menu price, modifiers, delivery zone/fee/min order, promotions engine, COD cap) |
| `drc-orders.service.ts` | checkout (COD / online), order views, history, public tracking, cancel, staff list/retry/reject |
| `drc-pos-bridge.service.ts` | hands an online order to the POS (`OrdersService` create/addLine/confirm + `OrderKitchenService.send`) as a configured service employee |
| `drc-account.service.ts` | profile, address book, favourites, reorder, loyalty summary, offers |
| `drc-reservations.service.ts` | RSV first cut: settings, availability slots, create, cancel |
| `drc-service-calls.service.ts` | service-call catalog, guest calls with qty lines, staff view/ack/resolve, history, response-time report, ring + escalation tick |
| `drc-public.controller.ts`, `drc-qr-public.controller.ts`, `drc-admin.controller.ts` (+ `DrcServiceCallsController`) | controllers |
| `drc-jobs.service.ts` | setInterval jobs |
| `dto/*.ts` | validation |

Outside the folder (new files only): migration `src/database/migrations/20261105160000_direct_channels.ts`, seed `src/database/seeds/082_direct_channels_permissions.ts`.
EDITED existing files: NONE (`/tmp/orig_C1_DRC/EDITED_FILES.txt` is empty). The migration adds ONE nullable column to an existing table: `pos_orders.source_channel` ('web'|'app').

## 2. WIRING THE LEAD MUST DO
1. `app.module.ts`: add `DirectChannelsModule` to `imports` (it already imports PosModule, which exports `OrdersService` and `OrderKitchenService`; QrModule is imported too).
2. Run migration `20261105160000` and seed `082`.
3. Per branch (admin): `PUT /direct/settings?branch_id=` with `online_enabled:true`, `pos_terminal_id`, `pos_user_id` (an active employee whose roles hold `pos.order.create`, `pos.order.update`, `pos.order.view_all`, `pos.kds.send`-equivalent in that branch, same as QR direct mode). A shift + cash session must be open on that terminal or the order waits (see 6).
4. Optional env: `DRC_OTP_FIXED_CODE=123456` (ignored when `NODE_ENV=production`) so the mock OTP is testable without SMS.
5. Real providers later: write a class implementing `OtpProvider` (SMS/WhatsApp) and one implementing `PaymentGateway` (the gateway's server SDK; the browser sends only the gateway token), then change the two `useClass` lines. Keys the owner must supply: SMS/WhatsApp sender credentials, payment gateway merchant id + secret + webhook secret (webhooks are NOT built), maps are not used here.
6. Hook points NOT needed: the module reads POS tables only through the exported services and plain selects (`pos_orders.status`, `pos_invoices`).

## 3. Endpoints (prefix `/api/v1`) - 68
Public open: `GET /public/menu/:branch_code`, `GET /public/direct/branches`, `/branches/nearest`, `/coverage`, `/offers`, `/orders/track/:token`, `/reservations/availability`; auth `POST /public/direct/auth/guest|otp/request|otp/verify|refresh`.
Public session (guest or customer, `Authorization: Bearer drc_...`): `POST /auth/logout`, cart `GET|PUT|DELETE /cart`, `POST /cart/lines`, `PATCH|DELETE /cart/lines/:lineId`, `POST /cart/quote`, `POST /checkout`, `GET /orders/:id`, `POST /orders/:id/cancel`, `POST /reservations`, `POST /reservations/:code/cancel`.
Public customer only: `GET|PATCH /me`, `GET|POST /me/addresses`, `PATCH|DELETE /me/addresses/:id`, `POST /me/addresses/:id/default`, `GET /me/orders`, `POST /me/orders/:id/reorder`, `GET /me/favorites`, `PUT|DELETE /me/favorites/:itemId`, `GET /me/loyalty`, `GET /me/reservations` (all under `/public/direct/`).
Table QR guest (additive, same session token as `/public/qr/s/:t/...`): `GET /public/qr/s/:t/service-catalog`, `GET|POST /public/qr/s/:t/service-calls`, `DELETE /public/qr/s/:t/service-calls/:requestId`.
Staff (JWT): `/direct/settings` GET/PUT (`drc.settings.manage`), `/direct/seo/:type/:id` PUT/DELETE (`drc.settings.manage`), `/direct/orders` GET, `/:id` GET (`drc.order.view`), `/:id/push|cancel|reject` POST (`drc.order.manage`), `/direct/reservation-settings` GET/PUT (`drc.settings.manage`), `/direct/reservations` GET + `/:id/cancel` POST (`drc.reservation.manage`), `/direct/service-catalog` GET/POST/PATCH/DELETE + `POST /seed-defaults` and `/direct/service-settings` GET/PUT (`pos.qr.manage`), `/pos/service-calls` GET, SSE `/stream`, `POST /:id/acknowledge|resolve` (`pos.qr.serve`), `GET /history`, `/report` (`pos.qr.report`).

## 4. Decisions
* **Sessions (BR-DRC-09)**: `sec_sessions` has a FK to `sec_users`, so customers cannot live there. `drc_sessions` copies the design (opaque 30 min access token, rotating 30-day refresh token, SHA-256 hashes only, revocation). Guests: 12 h token, no refresh. Gap vs the audit text "sessions must come from SEC": needs a SEC change to accept a customer principal.
* **OTP**: 6 digits, 5 min, 5 wrong tries lock, 3 requests per phone per 10 min, per-IP limits. New phone: verify needs `name` + `consent_given:true` (code stays valid) and creates the CRM customer with consent source web/mobile. Blacklisted customers get `403 DRC_CUSTOMER_BLOCKED`. Social login: NOT built.
* **Quote**: client never sends prices. Menu channel = POS type of the order (delivery->`delivery`, pickup->`takeaway`, dine_in->`dine_in`). Required modifier groups use the POS rules. Delivery needs coordinates inside an active polygon/radius zone (named-area zones need an area name and are skipped). Promotions through `PromotionsService.evaluateOrder` (a failure only adds a warning). `quote_hash` + `expected_total` give `409 DRC_PRICE_CHANGED`. Tax is NOT added by the quote (menu prices as the POS sells them); the POS issues the tax invoice.
* **Checkout**: `idempotency_key` required (same key = same order). COD cap per branch (`cod_max_amount`, null = no cap) `422 DRC_COD_CAP_EXCEEDED`. Online: `PaymentGateway.charge` with the gateway token; declined -> order `payment_failed`, cart re-opened. Mock tokens: `tok_success` ok, `tok_declined` declined. Order numbers `W/A + yymmdd + 4 digits`.
* **POS bridge**: creates the POS order (type delivery/takeaway/dine_in, note holds order no, guest contact, address with coordinates, schedule), adds lines (full POS validation), confirms, sends to kitchen if `auto_send_to_kitchen` and not scheduled, stamps `pos_orders.source_channel`. Failure never loses the order: `drc_orders.pos_error`, retried by the 30 s job (30 tries) or `POST /direct/orders/:id/push`. Scheduled orders are pushed when `scheduled_for <= now + min_prep_minutes`.
* **Customer status** = `received, accepted, preparing, ready, completed, cancelled, rejected, payment_failed, awaiting_payment`, derived from our order + the POS order status. Delivery "out for delivery"/driver location comes from D1/D2 and is NOT wired here.
* **Reorder**: re-adds lines through the normal cart rules; skipped lines and price changes are reported. **Favourites** shown with today's availability and price per branch (`?branch_code=`).
* **Allergens (BR-DRC-10)**: items carry `allergens`; per-branch `require_allergen_ack` makes checkout demand `allergen_ack:true` when the cart holds allergens; `allergen_notice` text per language is returned with the menu.
* **SEO**: `drc_seo_meta` per branch/category/item/locale (title, description, slug, keywords, noindex); the public menu returns `seo` (by entity id) and a schema.org `json_ld` (Restaurant/Menu/MenuItem).
* **Service calls**: a guest call is a normal `qr_service_requests` row (`need_service`/`other` for catalog items, `call_waiter` for the button), so the existing `/public/qr/s/:t/requests`, waiter endpoints, notifications, escalation and QR reports are unchanged. Qty lines in `drc_service_call_lines` (a repeat press ADDS quantity, capped at the catalog item's `max_qty`). One open catalog call per table (anti-spam of the QR module); extra items join it. Ring: every `ring_interval_seconds` (default 15) while pending, a `request_ring` notification (+1 `ring_count`) is written and the SSE `/pos/service-calls/stream` emits a new event (frontend plays the sound on every `ring_count` increase / new call); after `escalate_after_seconds` (default 60) the call turns red and a manager notification is written; rings stop at `max_rings` (40). Acknowledge/resolve record who answered (`acknowledged_by`) and `response_seconds`; the guest sees the first name only.
* **Reservations**: seat-based capacity = sum of seats of active tables x `capacity_percent`; slot grid inside the open window in the branch time zone; a booking holds seats not a table (`table_id` stays NULL until the owner's table-model expansion). Per-branch advisory lock prevents overbooking.

## 5. Error codes (all `{code,message}`)
Auth: `DRC_UNAUTHENTICATED` 401, `DRC_SESSION_EXPIRED` 401, `DRC_LOGIN_REQUIRED` 403, `DRC_RATE_LIMITED` 429, `DRC_OTP_INVALID` 422, `DRC_OTP_LOCKED` 429, `DRC_REGISTRATION_REQUIRED` 422 (`fields`), `DRC_CUSTOMER_BLOCKED` 403, `CRM_INVALID_PHONE` 422.
Menu/branch: `BRANCH_NOT_FOUND` 404, `DRC_ONLINE_DISABLED` 404, `DRC_SEO_ENTITY_NOT_FOUND` 422, `CHANNEL_NOT_ENABLED` 422 (menu).
Cart/quote: `DRC_BRANCH_REQUIRED`, `DRC_ITEM_NOT_SOLD`, `DRC_ITEM_UNAVAILABLE`, `DRC_ITEM_OPEN_PRICE`, `DRC_ITEM_NO_PRICE`, `DRC_MODIFIER_INVALID|DUPLICATE|COUNT`, `DRC_CART_FULL`, `DRC_CART_LINE_NOT_FOUND` 404, `DRC_ADDRESS_NOT_FOUND` 404, `DRC_ORDER_TYPE_DISABLED`, `DRC_ADDRESS_OUT_OF_ZONE`, `DRC_BELOW_MIN_ORDER`, `DRC_SCHEDULING_DISABLED`, `DRC_SCHEDULE_TOO_SOON|TOO_FAR` (the last group are quote `issues[]`, checkout answers `422 DRC_CART_INVALID`).
Checkout: `DRC_CART_EMPTY` 409, `DRC_CART_INVALID` 422, `DRC_ADDRESS_REQUIRED` 422, `DRC_PRICE_CHANGED` 409 (`quote`), `DRC_ALLERGEN_ACK_REQUIRED` 422, `DRC_COD_CAP_EXCEEDED` 422, `DRC_COD_DISABLED` 422, `DRC_ONLINE_PAYMENT_DISABLED` 422, `DRC_PAYMENT_TOKEN_REQUIRED` 422, `DRC_PAYMENT_DECLINED` 422, `DRC_GUEST_CONTACT_REQUIRED` 422, `DRC_ORDER_NO_BUSY` 409.
Orders: `DRC_ORDER_NOT_FOUND` 404, `DRC_CANNOT_CANCEL` 409, `DRC_CUSTOMER_NOT_FOUND` 404, `DRC_ITEM_NOT_FOUND` 404.
Reservations: `DRC_RESERVATIONS_DISABLED` 404, `DRC_PARTY_TOO_LARGE` 422, `DRC_SLOT_INVALID` 422, `DRC_SLOT_FULL` 409, `DRC_RESERVATION_NOT_FOUND` 404, `DRC_RESERVATION_NOT_CANCELLABLE` 409.
Service calls: `DRC_SERVICE_EMPTY` 422, `DRC_SERVICE_ITEM_NOT_FOUND` 404/422, `DRC_SERVICE_CODE_EXISTS` 409, `DRC_SERVICE_NAMES_INVALID` 422, `DRC_SERVICE_QTY_INVALID` 422; plus the QR codes (`QR_SESSION_EXPIRED` 401, `QR_RATE_LIMITED` 429, `QR_REQUEST_NOT_FOUND`, `QR_REQUEST_CLOSED`, `QR_BAD_TIMEZONE`).

## 6. Jobs (`DrcJobsService`, setInterval 5 s, unref'd)
Every 5 s: `ringTick` (state rows for pending calls, ring, escalate). Every 30 s: push waiting online orders to the POS. Hourly: delete OTP codes > 24 h and sessions expired > 7 days, sweep limiter.

## 7. Known gaps (honest list)
1. Not compiled / linted / run. 2. Social login, push notifications to customers (FR-DRC-015), gateway webhooks / 3-D Secure (`requires_action`), real SMS - not built (interfaces + mocks only for OTP and payment). 3. Online payments and COD collection are recorded in `drc_payments` / `drc_orders.payment_status` but NOT posted to POS payments / accounting (the POS order is created unpaid; the cashier/driver settles it). 4. Delivery fee is not a POS line; the POS total can differ from the customer quote (promotions are re-evaluated by the POS; coupon redemption is not recorded). 5. Combos cannot be ordered online (items only). 6. Customer sessions are not in `sec_sessions` (see 4). 7. No paging on the public menu (filters q/category/allergens/availability only). 8. Delivery tracking with driver location (FR-DRC-009 for delivery) and profitability report (FR-DRC-021) / migration campaigns (FR-DRC-022) not built. 9. Reservations: seat capacity only, no table assignment, no deposits/reminders, no staff create/edit. 10. Rate limits are in-memory per process. 11. Guest -> customer cart merge only via `merge_guest_token` on verify.
