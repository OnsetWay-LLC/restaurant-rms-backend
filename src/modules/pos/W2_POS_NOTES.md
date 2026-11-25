# W2_POS notes (2026-11-04)

Migration `20261104110000_pos_wave.ts`, seed `070_pos_wave_permissions.ts`. Nothing could be compiled or run: only `tsc --noResolve` syntax check. Run `npm run build && npm run lint` first.

## Files
New (all in `src/modules/pos/orders/`): `post-send-hooks.service.ts`, `line-ops.service.ts`, `kitchen-ack.service.ts`, `wave-catalog.service.ts`, `wave-jobs.service.ts`, `wave.controllers.ts`, `dto/wave.dto.ts`.
Edited (additive): `pos.module.ts` (providers/controllers), `orders/order-kitchen.service.ts` (send filter, void disposition, hooks, undo cleanup), `orders/dto/kitchen.dto.ts` (`course` on send, `disposition` on void), `notifications/notification-types.ts` (+1 type `pos.kitchen_change_unacked`, the frontend needs a sentence for it).
No existing route, permission or error code changed.

## Decisions on the audit questions (defaults, easy to change)
- Ack escalation (Q3): 120 s default per branch (`pos_wave_settings`, `PUT pos/kitchen/ack-settings/:branchId`), recipients = holders of `pos.void.approve` in the branch (supervisor/manager).
- Waste (Q1): a void now has a stored disposition. Waste = the issued stock stays issued (as before) AND a row goes to `pos_waste_log` with the cost of the issued ingredients (pro rata for partial voids). No new journal entry: the cost already left stock/COGS through the sale issue. A reclass to a waste expense account needs a mapping key in `accounting.constants.ts` (LOY-only file) - not done.
- Favorites (Q5): per user pins + automatic best sellers of the branch (paid/closed orders, last N days) + the user's recent items (14 days).
- PLU lives in `pos_plu_codes` (per branch), NOT in `mnu_items`, because the menu module must not be touched. `GET menu/items/lookup` is unchanged; use `GET pos/menu/plu/:code`.
- Modifier options carry no recipe (`PosStockService.portion` is keyed on the item), so editing modifiers of a sent line does not re-issue stock; the response says `stock: unchanged`. A ready/served line cannot be edited (409 `POS_LINE_NOT_EDITABLE`: void and add again). If modifiers ever get recipes, the hook point is `LineOpsService.editModifiers`.

## Endpoints (prefix /api/v1)
| Method | Path | Permission | Notes |
|---|---|---|---|
| PUT | pos/orders/:id/lines/:lineId/modifiers | pos.order.update (+ pos.void.apply and manager approval if the line was sent) | body `modifiers[{group_id,option_id}]`, `reason` (required if sent), `approver_pin`, `approver_user_id`. Event `line_modifiers_changed`; creates an ack when sent. |
| POST | pos/orders/:id/lines/:lineId/actions/swap | same rule | body `item_id`, `quantity?`, `modifiers?`, `open_price?`, `reason`, `reason_code?`, `disposition?` (returned\|waste), approval fields. Old line removed (unsent) or voided (sent: returned if kitchen_status=sent, waste if ready). New line is UNSENT: call send. Event `line_swapped`. |
| POST | pos/orders/:id/lines/:lineId/actions/duplicate | pos.order.update | body `quantity?`. New unsent line, re-priced from the current menu. Event `line_duplicated`. |
| POST | pos/orders/:id/actions/copy-from/:srcId | pos.order.update | body `include_notes?`. Copies active lines of another order of the same branch (own order, or `pos.order.view_all`). Response `copy:{copied,skipped[]}`. |
| POST | pos/orders/:id/lines/:lineId/actions/hold | pos.order.update | body `fire_at?` (ISO) or `minutes?`; none = manual fire. |
| POST | pos/orders/:id/lines/:lineId/actions/release | pos.order.update | un-hold without sending |
| POST | pos/orders/:id/lines/:lineId/actions/fire | pos.order.update | = send of that line |
| POST | pos/orders/:id/actions/hold-course | pos.order.update | `course`, `fire_at?`/`minutes?` |
| POST | pos/orders/:id/actions/fire-course | pos.order.update | `course` = send that course (includes its held lines) |
| GET | pos/kitchen/held?branch_id | pos.kitchen.view | held lines, `seconds_left`, `fire_error` |
| GET | pos/kitchen/acks?branch_id&station_id&status&limit | pos.kitchen.view | status open (default) / pending / escalated / acknowledged |
| POST | pos/kitchen/acks/:id/actions/acknowledge | pos.kitchen.update | 409 `POS_ACK_ALREADY` |
| POST | pos/kitchen/acks/actions/acknowledge | pos.kitchen.update | body `ids[]`; already-acknowledged ids go to `skipped` |
| GET/PUT | pos/kitchen/ack-settings/:branchId | pos.settings.manage | `ack_escalate_seconds` 10..3600 |
| SSE | pos/stream/kitchen-acks?branch_id&station_id | pos.kitchen.view | event `kitchen_acks`, same polling style as the other streams |
| GET | pos/menu/favorites?branch_id&channel&limit&days | pos.order.create | `{pinned, best_sellers, recent}` of BranchMenuItem (available only) |
| POST | pos/menu/favorites `{branch_id,item_id}` | pos.order.create | pin |
| DELETE | pos/menu/favorites/:itemId?branch_id | pos.order.create | unpin |
| GET | pos/menu/plu/:code?branch_id&channel | pos.order.create | 404 `POS_PLU_NOT_FOUND`; returns `{code,item}` |
| GET / PUT / DELETE | pos/plu-codes (?branch_id) / pos/plu-codes `{branch_id,item_id,code}` / pos/plu-codes/:id | order.create / pos.plu.manage | 409 `POS_PLU_TAKEN`; one code per item per branch |
| GET | pos/quick-notes?branch_id&include_inactive | pos.order.create | branch notes + global notes |
| POST / PATCH / DELETE | pos/quick-notes | pos.quicknote.manage | 409 `POS_QUICK_NOTE_EXISTS` |
| GET | pos/waste-log?branch_id&from&to | pos.waste.view | rows + `by_reason` + `total_cost` |

## Changed existing endpoints (all additive)
- `POST pos/orders/:id/actions/send`: optional `course`. Held lines are skipped by a plain send (no `line_ids`, no `course`); `line_ids` or `course` fire them. Sent lines clear `held/fire_at`.
- `POST pos/orders/:id/lines/:lineId/actions/void`: optional `disposition` (`returned|waste`). Default unchanged (`not_prepared` returns, other reasons keep stock) but now stored (`void_disposition`, event field `disposition`) and waste goes to `pos_waste_log`. A void also creates a kitchen ack. Undo of a void clears the disposition and removes the waste row.
- `GET pos/orders/:id` lines now include `held, fire_at, held_by, fire_error, void_disposition` (column additions).

## Error codes (new)
POS_ACK_NOT_FOUND 404, POS_ACK_ALREADY 409, POS_LINE_NOT_EDITABLE 409, POS_REASON_REQUIRED 422, POS_SWAP_NOT_ALLOWED 409, POS_SWAP_SAME_ITEM 422, POS_VOID_RETURN_NOT_ALLOWED 422, POS_COPY_SAME_ORDER / POS_COPY_OTHER_BRANCH / POS_COPY_NOTHING 422, POS_HOLD_TIME_AMBIGUOUS / POS_HOLD_TIME_INVALID 422, POS_LINE_NOT_HELD 409, POS_NOTHING_TO_HOLD 422, POS_PLU_NOT_FOUND 404, POS_PLU_TAKEN 409, POS_QUICK_NOTE_EXISTS 409, POS_QUICK_NOTE_NOT_FOUND 404. Reused: VOID_APPROVAL_REQUIRED, PERMISSION_DENIED, POS_LINE_NOT_FOUND, POS_LINE_SENT, POS_ITEM_UNAVAILABLE, POS_MODIFIER_*.

## Jobs (`wave-jobs.service.ts`, setInterval 15 s, no overlap)
- Timed fire: held lines with `fire_at <= now` are sent as the user who held them (their authorization context and a one-branch scope are rebuilt from `held_by`; a minimal `AuthenticatedUserContext` is cast, only `claims.sub` and `authorization` are used by the send path). A failure (e.g. insufficient stock) clears `fire_at` and writes `fire_error`; the line stays held for a manual fire.
- Ack escalation: pending acks older than the branch delay become `escalated` and a notification `pos.kitchen_change_unacked` goes to `pos.void.approve` holders.

## Verified findings
- FR-POS-056: send already accepted `line_ids`; added `course` and hold/fire-course.
- FR-POS-054: the code already distinguished return vs keep by reason code; added the explicit disposition, the stored value, the waste log and report.
- Existing quirk NOT changed: a partial void with a non-returning reason calls `keepStock` on the whole line (all its remaining movements become non-reversible).

## Known gaps
- Acks are created for void / modifiers / swap only (quantity and notes of a sent line cannot be changed today).
- Swap does not send the new line by itself.
- No accounting reclass for waste (see above).
- FR-POS-038/055 not in scope of this task.
