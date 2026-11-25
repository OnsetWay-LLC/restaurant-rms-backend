# PUR gaps — notes (2026-11-03)

Audit: `/mnt/user-data/outputs/briefs/PUR_AUDIT.md`. Test plan: `briefs/PUR_GAPS_TESTPLAN.md`. Contract: `contracts/PUR_Gaps_Addendum_Contract_AR.md`.

## Files added
- `src/database/migrations/20261103150000_purchasing_gaps.ts` (down() included)
- `src/database/seeds/066_purchasing_gap_permissions.ts`
- `common/purchasing-jobs.service.ts` (daily: scores, agreement alerts, RFQ no_response)
- `supplier-items/supplier-score-snapshots.service.ts`, `supplier-alerts.controller.ts`, `dto/supplier-score.dto.ts`
- `return-suggestions/*` (service, controller, dto)
- `landed-cost/item-weights.service.ts`, `item-weights.controller.ts`
- `invoices/invoice-fx.ts` (+ spec), `orders/dto/submit-purchase-order.dto.ts`

## Files edited (additive)
`purchasing.module.ts`, `common/idempotency.service.ts` (runRequired), `common/document-events.service.ts` (silent events), `payments/*` (mandatory key, FX), `invoices/*` (currency fields, FX conversion), `orders/*` (agreement fields, confirm flags), `receipts/goods-receipts.service.ts` (suggestion on post), `supplier-items/supplier-items.service.ts` (overlap, expired, expiring), `landed-cost/*` (weight), `rfq/*` (no_response).

## Wiring needed by the lead
None in other modules. Run migration + seed 066. Accounting keys: none new (`fx_gain_loss` already exists). Notification types: reuses `pur.document_status` (no edit of `notification-types.ts`); the frontend should render `params.event` = `agreement_expiring | score_low | return_suggested`.

## Decisions / known gaps
- Unique index `uq_pur_supplier_items_active` is replaced by a service-level overlap check (advisory lock); down() restores it after deactivating older duplicates.
- Return suggestion is a record, not a `pur_returns` row (rejected stock never existed). Reversing a posted receipt does not dismiss its draft suggestion automatically.
- FX: conversion invoice currency -> book (branch) currency happens once at invoice create/update; PO currency stays the branch currency. Payment realized difference booked as its own `payment` entry (Dr/Cr cash vs `fx_gain_loss`).
- Not built: BR-PUR-03 amount thresholds, supplier bilingual name/default currency/attachments, statement file upload, RFQ resend counter, SRS-named aliases.
- Nothing was compiled, linted or run. First step: `npm run build && npm run lint && npm test`.
