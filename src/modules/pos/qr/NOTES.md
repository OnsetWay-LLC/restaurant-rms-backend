# POS QR / waiter call / ready notification (decisions section F)

Status: written without being able to run `npm run build` / `npm run lint` / the API (no network, no
node_modules). Nothing here has been compiled or executed. Run build + lint + the test plan
(`/mnt/user-data/outputs/briefs/QR_TESTPLAN.md`) first and expect a few type fixes.

## 1. Files

Module folder `src/modules/pos/qr/`:

| File                                                                                                      | Purpose                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `qr-core.module.ts`                                                                                       | `QrCoreModule`: everything that does NOT need PosModule (hooks, sessions, tracker, notify, settings, limiter, providers). PosModule imports this one. |
| `qr.module.ts`                                                                                            | `QrModule`: controllers, drafts, conversion, requests, reports, jobs. Imports PosModule. Add THIS to `AppModule`.                                     |
| `qr-hooks.service.ts`                                                                                     | `QrHooksService`: the only class the POS code injects (4 never-throwing hooks).                                                                       |
| `qr-session.service.ts`                                                                                   | table sessions: scan, require, close, `onTableOccupied/onTableFreed`, `closeStale`                                                                    |
| `qr-settings.service.ts`                                                                                  | per-branch settings (defaults when no row)                                                                                                            |
| `qr-notify.service.ts`                                                                                    | staff notifications table, waiter assignment (section based, least loaded)                                                                            |
| `qr-tracker.service.ts`                                                                                   | order trackers, public status, board, opt-ins, `onOrderConfirmed/onOrderReady`, push + SMS layers                                                     |
| `qr-providers.ts`                                                                                         | `WebPushProvider` (default `DisabledWebPushProvider`), `NotificationProvider` (default `LogNotificationProvider`)                                     |
| `qr-rate-limiter.service.ts`                                                                              | in-memory sliding-window limiter                                                                                                                      |
| `qr-menu.service.ts`                                                                                      | QR menu (channel `qr_order`) + modifier validation with the POS rules/codes                                                                           |
| `qr-requests.service.ts`                                                                                  | service requests (guest + waiter side) and `escalateDue()`                                                                                            |
| `qr-drafts.service.ts`                                                                                    | shared guest draft, contact (phone), submit                                                                                                           |
| `qr-convert.service.ts`                                                                                   | waiter side of drafts: list/get/reject/convert; `autoConvert` for direct mode                                                                         |
| `qr-stream.service.ts`                                                                                    | snapshot for the SSE stream                                                                                                                           |
| `qr-reports.service.ts`                                                                                   | F12 reports                                                                                                                                           |
| `qr-jobs.service.ts`                                                                                      | 30 s timer (escalation) + 5 min housekeeping                                                                                                          |
| `qr-admin.service.ts`                                                                                     | token generate/regenerate/bind/unbind/generate-all/sheet, section waiters                                                                             |
| `qr-public.controller.ts`, `qr-admin.controller.ts`, `qr-serve.controller.ts`, `qr-reports.controller.ts` | controllers                                                                                                                                           |
| `qr.constants.ts`, `qr.types.ts`, `dto/*.ts`                                                              | shared                                                                                                                                                |

Outside the folder (the only two allowed): migration `src/database/migrations/20261102140000_pos_qr.ts`,
seed `src/database/seeds/063_pos_qr_permissions.ts` (pos.qr.manage, pos.qr.serve, pos.qr.report; OWNER/GM/BRANCH_MANAGER all,
SHIFT_SUPERVISOR serve+report, CASHIER/WAITER serve, accountants/CFO/AUDITOR report).

Tables (all `app.qr_*`): `qr_settings`, `qr_table_tokens`, `qr_section_waiters` (added: section-based assignment needs it),
`qr_table_sessions`, `qr_service_requests`, `qr_order_drafts`, `qr_order_draft_items`, `qr_order_trackers`,
`qr_push_subscriptions`, `qr_notifications`.

## 2. WIRING THE LEAD MUST DO (no existing file was touched)

### 2.1 `app.module.ts`

Add `QrModule` to `imports`.

### 2.2 `pos.module.ts`

```ts
import { QrCoreModule } from './qr/qr-core.module';
imports: [ ...existing, QrCoreModule ],
exports: [ ...existing, OrdersService, OrderKitchenService ],   // <- the two new exports QR needs
```

`QrModule -> PosModule -> QrCoreModule` has no cycle because QrCoreModule does not import PosModule.
TablesModule / KitchenModule do not exist as separate modules: `TablesService`, `KitchenService`, `TableOpsService`, `OrderOpsService`,
`InvoicesService` all live in PosModule, so nothing else has to be exported. QR reads `tbl_tables` / `pos_orders` directly.

### 2.3 Hook calls (inject `private readonly qr: QrHooksService` from `./qr/qr-hooks.service` - path from `pos/orders`: `../qr/qr-hooks.service`)

Call each hook AFTER the POS transaction has committed. All four never throw, so no try/catch needed. `await` them or `void` them.

| Event                                 | Where                                                                                                               | Call                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| table occupied                        | `OrdersService.create`, after the transaction returned `orderId`, when `dto.table_id`                               | `await this.qr.onTableOccupied(dto.table_id)`                                           |
| table occupied (moved)                | `OrderOpsService.transfer`, after commit, new table                                                                 | `await this.qr.onTableOccupied(dto.table_id)`                                           |
| table freed - paid                    | `InvoicesService` (issue invoice, where the table becomes `cleaning`), after commit                                 | `await this.qr.onTableFreed(order.table_id, 'paid')`                                    |
| table freed - cancelled               | `OrdersService.cancel`, after commit                                                                                | `await this.qr.onTableFreed(order.table_id, 'cancelled')`                               |
| table freed - moved/merged/split away | `OrderOpsService` every `releaseTable(trx, tableId)` caller (transfer old table, merge source, split), after commit | `await this.qr.onTableFreed(tableId, 'order_moved')`                                    |
| table freed - manual                  | `TablesService.setStatus` when `dto.status === 'available'`; `TableOpsService.unmerge`                              | `await this.qr.onTableFreed(id, 'table_released')`                                      |
| order confirmed                       | `OrdersService.confirm` and `OrderKitchenService.send`, after commit                                                | `await this.qr.onOrderConfirmed(order.id)` (creates the tracker for non dine-in orders) |
| order ready                           | `KitchenService.setLineStatus`, after the transaction, when `next === 'ready' && result.order_status === 'ready'`   | `await this.qr.onOrderReady(result.order_id)`                                           |

Safety net: the hooks are an optimisation. Every guest call re-checks that the session's order is still the table's active order, and
the job closes orphan sessions every 5 min, so a missed hook can never let a stale session through. Only the "ready" notification
(waiter notice, push/SMS) and the automatic tracker really depend on `onOrderReady` / `onOrderConfirmed`; without them use
`POST /pos/qr/trackers` (receipt token) and `POST /pos/qr/trackers/by-order/:orderId/resend-ready`.

Receipts: print the QR of `POST /pos/qr/trackers {order_id}` -> `url` (needs env `QR_PUBLIC_BASE_URL`) or build `<front>/o/<tracker_token>`.

### 2.4 Environment

| Var                                                               | Use                                                                                                                                            |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `QR_PUBLIC_BASE_URL`                                              | front-end base (no trailing slash). Table QR = `<base>/qr/t/<token>`, tracker = `<base>/o/<token>`. Without it the API returns `qr_path` only. |
| `TRUST_PROXY`                                                     | already used by main.ts; needed so `req.ip` (rate limit) is the real client IP behind nginx                                                    |
| `QR_VAPID_PUBLIC_KEY`, `QR_VAPID_PRIVATE_KEY`, `QR_VAPID_SUBJECT` | only for a real Web Push provider (see 5)                                                                                                      |

Guest tokens travel in the URL path (`/public/qr/s/:sessionToken/...`), so main.ts CORS (`allowedHeaders`) needs no new header.

## 3. Endpoints (prefix `/api/v1`) - 44

### Public (no JWT)

| Method | Path                                                        | Body / query                                                                                                                               | Notes                                                                                                                                  |
| ------ | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/public/qr/t/:tableQrToken/session`                        | -                                                                                                                                          | returns/creates the ACTIVE session: `{session_token, table:{code}, branch_id, order_mode, allow_phone_entry}`. 20/min/IP, 30/min/token |
| GET    | `/public/qr/s/:sessionToken`                                | -                                                                                                                                          | state: open draft (items with `device_id`), sent drafts, active requests                                                               |
| GET    | `/public/qr/s/:sessionToken/menu`                           | -                                                                                                                                          | branch menu for channel `qr_order` (same prices/availability/modifier groups as POS)                                                   |
| POST   | `/public/qr/s/:sessionToken/requests`                       | `type` (call_waiter/order_more/bill/need_service/help_complaint), `sub_type` (water/napkins/other, only need_service), `note`, `device_id` | repeat press -> `repeated:true`, `since` refreshed                                                                                     |
| GET    | `/public/qr/s/:sessionToken/requests`                       | -                                                                                                                                          | active requests of the table                                                                                                           |
| DELETE | `/public/qr/s/:sessionToken/requests/:requestId`            | -                                                                                                                                          | guest cancels                                                                                                                          |
| POST   | `/public/qr/s/:sessionToken/draft/items`                    | `device_id`, `item_id`, `quantity`, `modifiers[{group_id,option_id}]`, `notes`                                                             | returns the new state                                                                                                                  |
| PATCH  | `/public/qr/s/:sessionToken/draft/items/:itemId`            | `device_id`, `quantity?`, `notes?`                                                                                                         | only the device that added it                                                                                                          |
| DELETE | `/public/qr/s/:sessionToken/draft/items/:itemId?device_id=` | -                                                                                                                                          | only the device that added it                                                                                                          |
| PUT    | `/public/qr/s/:sessionToken/draft/contact`                  | `device_id`, `phone`                                                                                                                       | F9; answer is only `{saved:true}` (never says whether the phone is a customer)                                                         |
| POST   | `/public/qr/s/:sessionToken/draft/submit`                   | `device_id`, `note?`                                                                                                                       | assisted -> draft `submitted`; direct -> converted + sent to kitchen                                                                   |
| GET    | `/public/qr/o/:trackerToken`                                | -                                                                                                                                          | `{order_no, status, ready_at, vibrate, poll_after_seconds}` and nothing else                                                           |
| GET    | `/public/qr/o/:trackerToken/stream`                         | -                                                                                                                                          | SSE of the same object, closes on completed/cancelled (max 2 h)                                                                        |
| POST   | `/public/qr/o/:trackerToken/notify`                         | `channel` sms/whatsapp, `phone`                                                                                                            | transactional opt-in; phone dropped after sending                                                                                      |
| POST   | `/public/qr/o/:trackerToken/push`                           | `endpoint` (https), `keys{p256dh,auth}`                                                                                                    | stores the subscription                                                                                                                |
| GET    | `/public/qr/push/config`                                    | -                                                                                                                                          | `{enabled, public_key}`                                                                                                                |
| GET    | `/public/qr/board?branch=<uuid>`                            | -                                                                                                                                          | `{ready:[no], preparing:[no]}` of non dine-in orders (last 12 h)                                                                       |

### Manager (JWT, `pos.qr.manage`)

| Method    | Path                                             | Notes                                                                                                                                                                                  |
| --------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST      | `/pos/qr/tables/:tableId/token`                  | generate (idempotent)                                                                                                                                                                  |
| POST      | `/pos/qr/tables/:tableId/token/regenerate`       | new token, old QR stops working                                                                                                                                                        |
| POST      | `/pos/qr/tables/:tableId/token/unbind` / `/bind` | disable / re-enable the printed QR                                                                                                                                                     |
| POST      | `/pos/qr/tokens/generate-all`                    | body `{branch_id}`; tokens for every active table without one                                                                                                                          |
| GET       | `/pos/qr/sheet?branch_id=`                       | F17 printable data per table (code, section, token, qr_path, qr_url)                                                                                                                   |
| GET / PUT | `/pos/qr/settings?branch_id=`                    | `qr_enabled, hall_screen_only, order_mode, escalation_minutes, allow_phone_entry, direct_user_id, connectivity_checked, connectivity_note, pager_notice_date, pager_decommission_date` |
| GET / PUT | `/pos/qr/sections/:sectionId/waiters`            | `{user_ids:[]}`                                                                                                                                                                        |
| POST      | `/pos/qr/requests/:id/reassign`                  | `{user_id}`                                                                                                                                                                            |

### Waiter (JWT, `pos.qr.serve`)

| Method    | Path                                              | Notes                                                                                                                                                                   |
| --------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET       | `/pos/qr/requests?branch_id=&status=&mine=`       | default pending+acknowledged, red first                                                                                                                                 |
| POST      | `/pos/qr/requests/:id/acknowledge` / `/resolve`   |                                                                                                                                                                         |
| GET       | `/pos/qr/drafts?branch_id=&status=&mine=`         | default `submitted`                                                                                                                                                     |
| GET       | `/pos/qr/drafts/:id`                              | items with device ids, allergy warnings, customer                                                                                                                       |
| POST      | `/pos/qr/drafts/:id/convert`                      | `{send_to_kitchen?, customer_id?}` -> adds the items to the table's open order through `OrdersService.addLine`; response lists `failed`, `warnings`, `allergy_warnings` |
| POST      | `/pos/qr/drafts/:id/reject`                       | `{reason}`                                                                                                                                                              |
| GET       | `/pos/qr/notifications?branch_id=&unread=&limit=` |                                                                                                                                                                         |
| POST      | `/pos/qr/notifications/:id/read`                  |                                                                                                                                                                         |
| POST      | `/pos/qr/trackers`                                | `{order_id}` -> receipt token (idempotent)                                                                                                                              |
| GET       | `/pos/qr/trackers/by-order/:orderId`              | same                                                                                                                                                                    |
| POST      | `/pos/qr/trackers/by-order/:orderId/resend-ready` | manual re-send                                                                                                                                                          |
| GET (SSE) | `/pos/qr/stream?branch_id=&mine=`                 | `{requests, drafts, notifications}` every change (2 s poll, like `/pos/stream`); send the JWT in the Authorization header                                               |

### Reports (JWT, `pos.qr.report`) - query `branch_id, from, to, tz` (default last 30 days, Asia/Amman)

`GET /pos/qr/reports/summary` (requests by type, call_waiter count vs direct/assisted orders, avg response, abandonment rate, per-waiter, peak hours),
`GET /pos/qr/reports/response-times`, `GET /pos/qr/reports/peak-hours`.

## 4. Behaviour and decisions

- Session = one occupancy: bound to the table's active order id; a changed/ended order closes it (drafts abandoned, calls cancelled). Old link -> `401 QR_SESSION_EXPIRED`. A merged secondary table follows its main table's order.
- A QR scanned on a table with no open order -> `409 QR_TABLE_NOT_OCCUPIED` ("ask the waiter"). The guest cannot open a table (no self-start).
- Assignment: least-loaded waiter of the table's section (`qr_section_waiters`); if the section has none, the order's `responsible_user_id`.
- Anti-spam: one active request per table + type; for `need_service` per sub type too (water and napkins can both be open). Repeat press: `since`, `press_count` update + warning notification to the waiter. Escalation counts from the FIRST press (`created_at`).
- Escalation (job, 30 s): pending longer than `escalation_minutes` (default 3) -> `is_red`, `escalated_at`, notification `request_escalated` (severity red, target manager).
- Assisted (default): submit -> draft `submitted`, notification to the assigned waiter (warning if allergies). Waiter `convert` adds the lines to the table's OPEN order via `OrdersService.addLine` (full POS validation, VIP discount recalculation, cart trail). Partial success is reported per item; converted items are not added twice on retry. Draft statuses: open, submitted, converting, converted, rejected, abandoned, expired.
- Direct: needs `direct_user_id` (an active employee whose roles have `pos.order.update` + `pos.order.view_all` in the branch). On submit the conversion runs as that employee and sends the new lines to the kitchen. Any failure leaves the draft `submitted` and notifies the waiter (`draft_direct_failed`).
- Items remember `device_id`; after conversion `qr_order_draft_items.order_line_id` links to the POS line, so a later split-by-device can group lines.
- Prices: the guest sees channel `qr_order`; the order prices lines on its own channel (`dine_in`). If they differ the convert response has a `QR_PRICE_CHANGED` warning for that item.
- Phone (F9): normalised with `CustomersService.parsePhone`; only looks up an EXISTING customer (never creates one, never records marketing consent). The customer is attached at convert time with `OrdersService.update` when the order has none (VIP flow follows). Allergy warnings are copied from `crm_customer_preferences` onto the draft. Phones on drafts are deleted 24 h after the draft is closed; tracker phones are deleted right after the ready message (or at expiry).
- Tracker: 24 h token, statuses `confirmed | in_kitchen | ready | completed | cancelled`, no personal/payment data. Ready notification is claimed once (`ready_notified_at`): layer 1 Web Push (if provider enabled), layer 2 SMS/WhatsApp (if the customer opted in), layer 3 the status page (`vibrate: true`). Every send is logged in `qr_notifications` (channel, delivery_status, no phone number).
- `hall_screen_only` / `qr_enabled=false`: scan and every session call return `403 QR_DISABLED` (`reason`); board and trackers keep working.

## 5. Providers

- `QR_WEB_PUSH_PROVIDER` -> `DisabledWebPushProvider`. To enable: `npm i web-push`, write a class implementing `WebPushProvider` (VAPID keys from the env above, `webpush.sendNotification`, map 404/410 to `gone:true`), and change the `useClass` in `qr-core.module.ts`.
- `QR_NOTIFICATION_PROVIDER` -> `LogNotificationProvider` (writes a masked line to the log). Replace with the SMS/WhatsApp gateway adapter.

## 6. Error codes

`QR_SESSION_EXPIRED` 401, `QR_TABLE_NOT_FOUND` 404, `QR_TABLE_NOT_OCCUPIED` 409, `QR_DISABLED` 403, `QR_RATE_LIMITED` 429, `QR_SUBTYPE_INVALID` 422, `QR_REQUEST_NOT_FOUND` 404, `QR_REQUEST_CLOSED` 409,
`QR_ASSIGNEE_INVALID` 422, `QR_DRAFT_EMPTY` 422, `QR_DRAFT_FULL` 422, `QR_DRAFT_INVALID` 422 (items[] says which), `QR_TOO_MANY_PENDING` 422, `QR_ITEM_NOT_FOUND` 404, `QR_ITEM_NOT_YOURS` 403, `QR_ITEM_OPEN_PRICE` 422,
`QR_PHONE_DISABLED` 403, `QR_DRAFT_NOT_FOUND` 404, `QR_DRAFT_NOT_PENDING` 409, `QR_NO_ORDER_ON_TABLE` 409, `QR_DIRECT_NOT_CONFIGURED` 422/409, `QR_DIRECT_USER_INVALID` 422, `QR_PAGER_DATES_INVALID` 422,
`QR_TOKEN_NOT_FOUND` 404, `QR_WAITER_INVALID` 422, `QR_TRACKER_NOT_FOUND` 404, `QR_ORDER_ALREADY_READY` 409, `QR_BAD_TIMEZONE` / `QR_BAD_RANGE` 422, `QR_NOTIFICATION_NOT_FOUND` 404.
POS codes are reused for the same rules: `POS_ITEM_NOT_SOLD`, `POS_ITEM_UNAVAILABLE`, `POS_ITEM_NO_PRICE`, `POS_MODIFIER_INVALID|DUPLICATE|COUNT`, `PERMISSION_DENIED`, `SCOPE_OUT_OF_BOUNDS`, `CRM_INVALID_PHONE`.

## 7. Jobs (`QrJobsService`, plain `setInterval`, unref'd)

Every 30 s: `escalateDue`. Every 5 min: close sessions whose order is gone, abandon open drafts idle > 3 h, release drafts stuck `converting` > 5 min, delete old guest phones, deactivate push subscriptions of expired trackers, sweep the limiter.

## 8. Known gaps / honest list

1. Not compiled, linted or run (see top). Likely friction points: knex generic chains (`.count<...>().groupBy`, `.select<...>(string[] + Raw)`), the `as unknown as AuthenticatedUserContext` in `QrConvertService.autoConvert` (the POS services only read `claims.sub` and `authorization.assignments`).
2. Web Push sender and the SMS/WhatsApp gateway are interfaces with safe defaults only.
3. Combos cannot be ordered from QR (items only); open-price items are rejected for QR.
4. The guest cannot open a free table; a convert needs the table's open order.
5. Convert needs the waiter to be able to edit that order (`pos.order.update`, and `pos.order.view_all` if not the responsible employee); the 30 s POS edit lock can answer `ORDER_LOCKED`.
6. Split-by-device is only prepared (`order_line_id` mapping); no POS split endpoint was added.
7. Rate limiter and menu cache are per process; fine for one restaurant on one instance.
8. The floor stream polls every 2 s like `/pos/stream` (no push bus); the tracker stream polls every 3 s per open connection.
9. Messages are not localised beyond the bilingual ready text; error messages are English like the rest of the API.
10. Reports cut days/hours in one IANA zone (default Asia/Amman) and count drafts that have at least one item.
