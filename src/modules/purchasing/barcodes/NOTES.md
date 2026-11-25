# X4 - Barcodes: menu scan + purchasing barcodes

## What exists vs what changed
Menu (already existed, confirmed): `POST /menu/items/:id/barcodes` and `DELETE /menu/items/:id/barcodes/:barcodeId`
(menu.controller.ts, perm `mnu.item.update`), same for combos (`/menu/combos/:id/barcodes`, `mnu.combo.update`);
`GET /menu/items/lookup?barcode=` (item detail only) and `GET /menu/lookup?barcode=` (item or combo).
Changed (additive): `GET /menu/lookup` now also takes `branch_id` + `channel` (both optional) and returns an extra `scan` block
(`MenuScanService`): names, sku, category, image_url, allergens, calories, status, base price, per channel
price + price_source + currency + effective tax group, availability (+ `is_86`), modifier group count. The old `type/item/combo` fields are unchanged.
`GET /menu/items/lookup` is unchanged (no branch/channel).

## Purchasing (new)
Table `app.pur_item_barcodes` (migration 20261111160000_x4_purchasing_barcodes): one row = one barcode on a purchased pack.
- `supplier_id` NULL = purchase-unit barcode of the inventory item (any supplier); NOT NULL = barcode the supplier uses (supplier item).
- Rule: a barcode (case-insensitive) always means the SAME item+UOM (DB trigger + service check, 409 `BARCODE_CONFLICT`);
  it can be registered once per supplier scope (409 `DUPLICATE_BARCODE`). Same barcode on several suppliers' items for the same item/unit is allowed (manufacturer EAN).
- Purchasing and menu barcodes are separate namespaces on purpose (a retail product can be bought and sold under the same EAN). They are NOT cross-checked.
- Optional `validate_checksum: true` on add: ean13/ean8/upc must have the right length and GS1 check digit (422 `INVALID_BARCODE_CHECKSUM`).

## Files
NEW: src/modules/purchasing/barcodes/{purchase-barcodes.service,purchase-barcodes.controller,purchase-barcode.dto}.ts, this NOTES.md,
src/modules/menu/menu-scan.service.ts, migration 20261111160000_x4_purchasing_barcodes.ts, seed 106_x4_barcode_permissions.ts.
EDITED (additive): menu/dto/item.dto.ts (ScanQueryDto), menu/menu-combos.controller.ts (lookup), menu/menu.module.ts,
purchasing/purchasing.module.ts, purchasing/orders/{purchase-orders.service.ts, dto/purchase-order-line.dto.ts},
purchasing/receipts/{goods-receipts.service.ts, dto/goods-receipt-line.dto.ts}, system-tools/data-io/data-entities.t1.ts.
(Supplier-item barcode routes live in the new controller; supplier-items.* untouched.)

## Endpoints
| Method | Path | Permission | Body / query |
|---|---|---|---|
| GET | /purchasing/lookup | pur.barcode.scan | query barcode (req), supplier_id?, branch_id? |
| GET | /purchasing/items/:itemId/barcodes | pur.barcode.scan | all barcodes of the item |
| POST | /purchasing/items/:itemId/barcodes | pur.barcode.manage | barcode, uom_id, barcode_type?, is_primary?, validate_checksum? |
| GET | /purchasing/suppliers/:supplierId/items/:id/barcodes | pur.barcode.scan | |
| POST | /purchasing/suppliers/:supplierId/items/:id/barcodes | pur.barcode.manage | barcode, barcode_type?, is_primary?, validate_checksum? (item+uom come from the supplier item) |
| DELETE | /purchasing/barcodes/:barcodeId | pur.barcode.manage | |
| GET | /menu/lookup | mnu.item.view | + branch_id?, channel? |
PO / GRN lines: `lines[].barcode` may replace `item_id`+`uom_id` (POST/PATCH purchase-orders, POST/PATCH goods-receipts). Resolved in the service before validation; `item_id` sent together with a barcode must match (422 `BARCODE_ITEM_MISMATCH`); `uom_id` sent explicitly wins over the barcode's unit. Unknown barcode: 404 `BARCODE_NOT_FOUND`.
Not wired: purchase requests, supplier invoices, RFQ lines (brief asked PO/GRN only); `receipt from order` already carries item ids.
Import/export entity: `purchasing-item-barcodes` (columns barcode, barcode_type, item_sku, uom_code, supplier_code?, is_primary; key = barcode+supplier_code).

## Scan answer (GET /purchasing/lookup)
item (sku, name, base uom, moving avg cost, batch flag), unit (scanned uom + factor_to_base = pack size), suppliers[] (agreed price, MOQ, lead time, tax group, preferred, price_expired, barcode_registered),
selected_supplier_id (asked, else preferred), tax_group_code, last_purchase (last POSTED GRN line for that item+unit; for supplier_id when given), stock (SUM of movements per warehouse in base uom, filtered by branch_id and the caller's data scope),
open_order_lines (PO status approved/sent/partially_received with qty remaining; max 50).

## Error codes
BARCODE_NOT_FOUND 404, ITEM_NOT_FOUND 404, UOM_NOT_FOUND 404, SUPPLIER_ITEM_NOT_FOUND 404, BARCODE_CONFLICT 409, DUPLICATE_BARCODE 409, INVALID_BARCODE_CHECKSUM 422, BARCODE_ITEM_MISMATCH 422, BRANCH_NOT_FOUND 404 (menu scan), INVALID_CHANNEL 400.

## Known gaps / unverified
- Nothing was compiled or run (no npm). Service/DTO type-checked in a stub harness only (/tmp/x4chk); menu-scan.service and the controllers were not.
- Tax RATE is not returned, only the group code. No item-level default purchase tax group exists in inv_items, so `tax_group_code` = selected supplier item's, else last purchase's.
- Stock is summed from inv_stock_movements (no reservations netted).
- The import engine bypasses the service-level checks; the DB trigger still rejects a barcode that points to a different item/unit.
- Permissions seed 106 grants CFO scan; the role is skipped if absent (X2 is renaming it).
