# W4_TRF_WHS — inventory wave (FR-INV-010, FR-WHS-003/004/005/006, BR-WHS-12)

Module `InventoryWaveModule` (added to `app.module.ts`). Tables in migration `20261104130000_trf_whs_wave.ts`; permissions in seed `072`.

## Files
`inventory-wave.module.ts`, `inventory-wave.controllers.ts`, `reservations.service.ts`, `warehouse-rules.service.ts`, `warehouse-rules.ts` (plain functions called by the stock-movement posting), `inventory-wave.types.ts`, `dto/inventory-wave.dto.ts`.

## Endpoints (prefix /api/v1/inventory)
| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | warehouses/:id/rules | inv.warehouse.view (warehouse branch) | temp, capacity, allowed_items_mode, allow_negative_stock |
| PATCH | warehouses/:id/rules | inv.warehouse.rules.manage | temp_min+temp_max (both or none, min<max), max_capacity + capacity_unit_id, allowed_items_mode off/warn/strict, allow_negative_stock |
| GET/PUT | warehouses/:id/allowed-items | view / rules.manage | PUT replaces the whole list `{item_ids:[]}` |
| DELETE | warehouses/:id/allowed-items/:itemId | rules.manage | 204 |
| GET | warehouses/:id/occupancy | inv.warehouse.view | occupied (converted to capacity unit), %, status ok/warning(>=80)/full(>=100) |
| GET/POST | warehouses/:id/access-grants | access.view / access.manage | `{user_id, access_level: view\|operate, expires_at?}` |
| DELETE | warehouses/:id/access-grants/:grantId | access.manage | 204 |
| POST | reservations | inv.reservation.create | `{item_id, warehouse_id, qty, uom_id?, source_type, source_ref_id?, notes?, expires_at?}` -> 409 INSUFFICIENT_AVAILABLE_STOCK / RESERVATION_ALREADY_EXISTS |
| GET | reservations(/:id) | inv.reservation.view | filters item_id, warehouse_id, status, source_type, source_ref_id |
| POST | reservations/:id/release, /consume | inv.reservation.manage | `{qty?}` (omit = all that is held) |
| GET | available-to-promise?item_id&warehouse_id? | inv.reservation.view | on_hand - active reservations - open transfer reservations |

Warehouse permissions are checked against the warehouse branch inside the service (same style as the existing `/inventory/warehouses/:id` routes).

## Behaviour hooks in stock movements (edited file: stock-movements.service.ts, 5 small additive edits)
- `postMovement` (non-system warehouses): `assertWarehouseRules` -> `WAREHOUSE_ACCESS_DENIED` (403) when the warehouse has valid grants and the actor has no `operate` grant; `ITEM_NOT_ALLOWED_IN_WAREHOUSE` (422) for stock coming IN in `strict` mode (reversals exempt; `warn` only logs).
- Access grants are enforced only for user-driven postings: `createMovement`, `relocate`, `postInternalTransfer` (transfer issue/receipt/return), `postInternalAdjustment` (counts, write-offs from non-system warehouses) via `PostingContext.enforceAccess`. POS, purchasing, production and reversals are not blocked.
- `allocateOutflow`: `allowNegative` now also requires `warehouses.allow_negative_stock` (default true -> no change; false forbids negative even when item + global allow it).

## Decisions / gaps
- Reservation is a hold only; it does not move stock. PRD (not built) must call reserve/consume. POS sales and transfers do not yet check reservations when taking stock; only reserve-time ATP and the ATP report subtract them.
- on_hand ignores batch status (blocked/expired batches count).
- Temperature: limits are stored/validated only (sensors out of scope). Cold/freezer are not forced to have limits.
- Capacity: informational occupancy only (no blocking on receipt). Items that cannot be converted to the capacity unit are counted in `items_not_convertible`.
- No OWNER bypass for a restricted warehouse: the owner must grant himself `operate` (he has access.manage).
- `warn` mode is a server log only (no response header yet).
