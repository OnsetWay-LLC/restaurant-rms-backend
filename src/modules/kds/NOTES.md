# K1_KDS — KDS tickets, course fire, bump/recall, rush mode, kitchen print jobs

Covers FR-KDS-002..007 and 009 (BR-KDS-03..12). Additive: `/pos/kitchen/*` routes are untouched.
Not verified by running (no npm/network): only a partial `tsc` stub pass (no errors in module files except stub gaps).

## Design

KDS tickets are derived from POS lines (`pos_order_lines.kitchen_status in sent/ready`, last 48 h) by `KdsSyncService`
(job every 3 s + lazy before `GET /kds/tickets`). One ticket per (order, station, send_batch). POS-side ready/served/void are
reflected back (POS void of a cooking item -> `void_requested`, of a queued item -> `voided`).
KDS item states: queued, cooking, ready, bumped, void_requested, voided (independent of order status, BR-KDS-12).
Bump-all is NOT built (decision B20); every action is per item. Recall restores the previous state and keeps started_at/ready_at.

## Files

migration `src/database/migrations/20261105100000_kds_tickets.ts`, seed `src/database/seeds/076_kds_permissions.ts`.
Module `src/modules/kds/`: kds.module.ts, kds.controllers.ts, kds-tickets.service.ts, kds-sync.service.ts,
kds-settings.service.ts, kds-print.service.ts, kds-jobs.service.ts, printer-provider.ts (interface + mock + registry),
pos-bridge.ts, kds.types.ts, dto/kds.dto.ts.
Tables: kds_settings, kds_station_settings, kds_printers, kds_tickets, kds_ticket_items, kds_order_courses, kds_bump_events,
kds_print_jobs, kds_item_actions. No sequences (uuid ids), so no sequence grants.

## Endpoints (prefix /api/v1/kds)

| method path                                                          | permission                                                                            | body/query                                                                                   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| GET tickets                                                          | kds.ticket.view                                                                       | branch_id, station_id?, include_closed?                                                      |
| GET stream (SSE)                                                     | kds.ticket.view                                                                       | same query                                                                                   |
| GET tickets/:id                                                      | kds.ticket.view                                                                       |                                                                                              |
| POST tickets/:id/priority                                            | kds.ticket.prioritize                                                                 | priority 0/1/2 (2 = rush)                                                                    |
| POST tickets/:id/move                                                | kds.ticket.prioritize                                                                 | station_id (human load balancing)                                                            |
| POST tickets/:id/reprint                                             | kds.print.reprint                                                                     | printer_id?                                                                                  |
| GET events                                                           | kds.ticket.view                                                                       | branch_id, ticket_id?, item_id?, limit?                                                      |
| GET overview                                                         | kds.ticket.view                                                                       | branch_id (station load + suggestions)                                                       |
| POST items/:id/start, ready, bump, recall                            | start: kds.ticket.start; others kds.ticket.bump (late recall needs kds.ticket.recall) | client_generated_id?                                                                         |
| POST items/:id/void-request                                          | kds.ticket.start                                                                      | reason, client_generated_id?                                                                 |
| POST items/:id/void-confirm, void-reject                             | kds.ticket.void-confirm                                                               | client_generated_id?                                                                         |
| POST items/:id/report-86                                             | kds.item.report-86                                                                    | reason_code, note?                                                                           |
| POST items/:id/report-waste                                          | kds.item.report-waste                                                                 | reason_code, qty?, note?                                                                     |
| GET orders/:orderId/courses                                          | kds.ticket.view                                                                       |                                                                                              |
| POST orders/:orderId/courses/:course/fire, hold                      | kds.course.fire                                                                       |                                                                                              |
| GET/PUT settings                                                     | view / kds.station.configure                                                          | branch_id + fields                                                                           |
| GET station-settings                                                 | kds.ticket.view                                                                       | branch_id                                                                                    |
| PUT stations/:id/settings                                            | kds.station.configure                                                                 | target_prep_seconds, warn_pct, critical_pct, rush_threshold, printer_id, fallback_printer_id |
| POST stations/:id/rush                                               | kds.station.configure                                                                 | active                                                                                       |
| GET/POST/PATCH printers, POST printers/:id/test                      | kds.print.view / kds.printer.manage                                                   |                                                                                              |
| GET print-jobs, POST print-jobs/process, POST print-jobs/:id/reprint | kds.print.view / kds.printer.manage / kds.print.reprint                               |                                                                                              |

## Error codes

KDS_TICKET_NOT_FOUND, KDS_ITEM_NOT_FOUND (404); KDS_COURSE_NOT_FOUND, KDS_STATION_NOT_FOUND, KDS_PRINTER_NOT_FOUND, KDS_PRINT_JOB_NOT_FOUND (404);
KDS_ITEM_STATE, KDS_ITEM_NOT_BUMPED, KDS_ITEM_VOID_REQUESTED, RECALL_WINDOW_EXPIRED, COURSE_ALREADY_COMPLETED, KDS_COURSE_STARTED,
KDS_VOID_ALREADY_APPLIED, ITEM_ALREADY_COMPLETED, KDS_TICKET_MERGE_CONFLICT (409);
KDS_COURSE_HELD, KDS_NOT_STARTED, KDS_THRESHOLDS_INVALID, KDS_PRINTER_INVALID, KDS_PRINTER_SAME, KDS_NO_PRINTER, KDS_PRINTER_EXISTS,
KDS_PRINTER_PROVIDER_UNKNOWN, KDS_STATION_INVALID, KDS_QTY_INVALID (422); PERMISSION_DENIED (403).

## Rules implemented

- Timer colour: green < warn_pct (70), yellow >= 70, red >= critical_pct (100) of target_prep_seconds from `fired_at` (station overrides branch; default target 600 s).
- Course hold: with `course_auto_hold` (default true) only the lowest course of an order fires on creation; higher courses stay `held` and are hidden from tickets.
  Auto-fire: previous courses all completed (every item bumped/voided) + `auto_fire_delay_seconds`. Manual fire before that = `early_fire` event.
- Rush: auto at >= rush_threshold (12) active tickets per station, leaves under ceil(70%) (12 -> under 9); manual rush stays until switched off.
- Recall: 60 s (setting) for anyone with kds.ticket.bump, after it kds.ticket.recall else 409 RECALL_WINDOW_EXPIRED.
- Idempotency: `client_generated_id` unique per (branch, event type); a repeat is accepted silently.
- Void: item cooking -> `void_requested`; chef confirms (`voided`) or rejects (only kitchen-origin requests).
- Print: job created when items fire for a station with a printer; 3 attempts (backoff 2 s, 4 s) then station fallback printer (status `rerouted`),
  then `failed` (critical log; ticket stays on the screen). Reprint creates a new job (kind `reprint`, parent_job_id) — original untouched.
  Providers: `mock` only (name starting FAIL / address containing fail|paper simulates errors). Real driver = implement `PrinterProvider` and `registry.register()`.
- report-86 inserts an open row in `mnu_item_suspensions` (repeat -> `already_reported: true`).
- Jobs: `KDS_JOBS_DISABLED=true` turns the timer off.

## Wiring for the lead (not done by me)

1. `app.module.ts`: add `KdsModule` to imports (one line).
2. Optional but recommended: export `KitchenService` from `PosModule` and import `PosModule` into `KdsModule`; `KdsPosBridge` then uses the official
   `setLineStatus` (order event trail + QR ready push). Without it, the bridge updates the POS line/order status directly (no order-event row, no QR push).
3. Optional: after POS "send to kitchen" call `KdsSyncService.syncOrder(orderId)` for instant tickets (otherwise <= 3 s).
4. Frontend should use /kds/* for the kitchen screen; /pos/kitchen/* keeps working.
5. Create printers + set station printer/fallback via the endpoints above. Owner supplies real printer driver/addresses later.

## Known gaps

- Waste is stored in `kds_item_actions` with downstream_status=pending_qlt; no inventory waste movement until the QLT waste log exists (K4). The item is not auto-voided.
- Manual `void-request`/kitchen-origin void confirm only changes the KDS item (`pos_action_required: true`); the POS void (stock, money) stays a POS action.
- Recall does not move the POS line back from ready. Offline mode (FR-KDS-008) is frontend/out of scope. No push/notification for print failures (logged only).
- Modification badge ("معدّل") for note edits after send is not built (needs a POS note-edit event).
