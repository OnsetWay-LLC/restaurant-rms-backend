# PRM — Promotions engine and coupons (src/modules/promotions)

Migration `20261102110000_create_promotions.ts` (30 tables `prm_*`, working `down()`), seed `060_promotions_permissions.ts` (25 permissions).
Verified: the migration SQL ran up / down / up on a throwaway PostgreSQL 16 (referenced tables stubbed); the key raw SQL (counter upsert, batch insert, reversal insert, category recursion, immutability triggers) ran by hand in psql; the pure engine passes its 23 specs; the module type-checks with tsc strict (stubs for Nest / class-validator). NOT run: `npm run build`, `npm run lint`, jest through the project config, any HTTP call (see Known gaps).

## Files

| File | Purpose |
|---|---|
| engine/engine.types.ts, money.ts, time.util.ts, conditions.ts | types, 4-decimal half-up money, branch-timezone windows, condition tree (depth<=3, nodes<=50, contradiction check) |
| engine/engine.ts | pure engine `evaluateCart(promos, cart, ctx)` and `limitScopes()`; no DB |
| engine/engine.spec.ts | 23 jest specs for the engine |
| dto/promotion.dto.ts, dto/runtime.dto.ts | class-validator DTOs |
| promotions.common.ts | schema const, errors, state transitions, paging |
| promotion-compiler.service.ts | builds / stores the rule snapshot (PromoDef), loads active promos, ruleset version `rs_<n>` |
| promotions-admin.service.ts | CRUD, rules, conditions, benefits, schedule, scope, customer scope, limits, tiers, slots, stacking, conflicts |
| promotion-lifecycle.service.ts | submit / approve (ops + finance) / reject / publish / pause / resume / archive / versions / rollback / `runDue` |
| promotion-margin.service.ts | margin policies, item cost via `RecipeCostingService`, margin simulation |
| promotion-settings.service.ts | central settings (cap, stacking mode, VIP precedence, thresholds) |
| promotions.service.ts | runtime facade: `evaluateOrder`, `applyToOrder`, `commitOrder`, `reverse`, `redeemCoupon`, `validateCoupon`, `discountCapacity`, `assertManualDiscountAllowed`, `sync`, `withTransaction` |
| coupons.service.ts | coupon CRUD, batches (up to 100000), CSV export, validate, atomic redeem, release, expiry |
| promotion-reports.service.ts | applications audit, performance, timeseries, cost report, variances, alerts, audit events |
| promotion-simulation.service.ts | async replay over 7..180 days of past orders |
| promotion-exceptions.service.ts | branch exception requests (extend_window creates a new draft version) |
| promotion-jobs.service.ts | `setInterval` jobs (see Jobs) |
| promotions.controllers.ts, promotions.module.ts | 4 controllers, module |

Module imports: `DatabaseModule`, `AuthModule`, `RecipesModule` (for item cost). Exports `PromotionsService`, `CouponsService`, `PromotionSettingsService`. Static `promotions/*` routes are in `PromotionsRuntimeController`, which is listed BEFORE `PromotionsController` in the module.

## Decisions

* Versioning: every version is its own `prm_promotions` row (same `code`, `version_no`+1). Counters, coupons and conflicts are keyed by promotion CODE so they survive a new version. Only one active-or-paused row per code (partial unique index); a scheduled new version can wait beside the active one.
* Every save recompiles a JSON snapshot (`ruleset_snapshot`); the engine only reads snapshots of `active` rows. Any publish / pause / expire / settings change bumps `prm_ruleset_state` (`rs_<n>`), returned by evaluate and sync.
* Precedence engine ("CANON §9.9" is not in the SRS text I was given; derived from the VIP FR and the POS discount acceptance text, please confirm): classes ordered VIP(0) in `canon` mode, customer-targeted promotion(1), general promotion(2), VIP(3) in `promotion_first` mode (this equals today's POS behaviour). A lower class on overlapping lines is blocked unless stackable (promotion `exclusivity='stackable'`, or VIP policy `stackable`). Inside a class: FR-PRM-018 (`exclusive_global`, `exclusive_in_group`, conflict matrix block_both / prefer_first / prefer_higher_value). Order: class, priority, total discount desc, created_at, id. Modes `priority` (default) and `best_for_customer` (subset search, cap 200, falls back to priority with trace `TRACE_FALLBACK_PRIORITY`). Setting: `prm_settings.vip_precedence`.
* Discounts are before tax (POS B1); tax is computed per line on the discounted price. Per-line allocation by largest remainder, so lines sum exactly to the promotion total. Quantities are expanded to units (max 500 per line).
* Total discount cap (percent / amount) counts manual + comp + VIP + promotions and trims the last applied promotions (`capped_amount`).
* Free items: accounted as sales discount by default (`prm_settings.free_item_accounting='sales_discount'`, mapping key `discount_promotions`).
* Central-only permissions are `tenant_only` and granted to no branch role; they use the default `RequirePermission` scope `tenant`. Read / POS routes use `scope:'any'`.

## Endpoints (72). Fields: `B` body DTO, `Q` query DTO. Central = restaurant-level permission.

| Method | Path | Permission | Input |
|---|---|---|---|
| POST | /promotions/evaluate | promotion.evaluate (any) | B EvaluateDto: branch_id, order_id or lines[], customer_id, channel, order_type, coupon_codes[], delivery_fee, opened_at, include_trace |
| POST | /promotions/preview | promotion.simulate (any) | B PreviewDto: promotion_id (draft ok), cart (EvaluateDto) |
| GET | /promotions/sync | promotion.evaluate (any) | Q branch_id |
| GET | /promotions/discount-capacity | promotion.evaluate (any) | Q order_id |
| GET / PUT | /promotions/settings | promotion.view (any) / promotion.settings.manage | B UpdatePromoSettingsDto |
| GET / PUT | /promotions/margin-policies | promotion.view (any) / promotion.margin.manage | B ReplaceMarginPoliciesDto |
| GET / PUT | /promotions/conflicts | promotion.view (any) / promotion.stacking.manage | B ReplaceConflictsDto |
| GET | /promotions/performance | promotion.report.view (any) | Q DateRangeQueryDto |
| GET | /promotions/reports/cost | report.promotion_cost.view (any) | Q DateRangeQueryDto |
| GET | /promotions/applications , /promotions/applications/:id | promotion.audit.view (any) | Q ListApplicationsQueryDto |
| GET | /promotions/offline-variances | promotion.variance.review (any) | Q ListVariancesQueryDto |
| POST | /promotions/offline-variances/:id/review | promotion.variance.review (any) | B review_status accepted/disputed, review_note |
| GET | /promotions/alerts | promotion.report.view (any) | Q open_only |
| POST | /promotions/alerts/:id/acknowledge | promotion.report.view (any) | |
| POST / GET | /promotions/exception-requests | promotion.exception.request (any) | B branch_id, promotion_id, request_type, requested_value_json, reason(>=20) ; Q status |
| POST | /promotions/exception-requests/:id/approve , /reject | promotion.approve | B comment |
| GET | /orders/:orderId/promotion-applications | promotion.view (any) | |
| POST | /orders/:orderId/promotion-applications/apply | promotion.evaluate (any) | B ApplyOrderDto: coupon_codes, opened_at, payment_method |
| POST | /orders/:orderId/promotion-applications/commit , /reverse | promotion.approve | B reverse: reason. (Test / back-office; POS calls the service directly) |
| GET / POST | /coupons | coupon.view (any) / coupon.manage | Q ListCouponsQueryDto ; B CreateCouponDto |
| POST / GET | /coupons/batches | coupon.generate / coupon.view (any) | B CreateBatchDto: name, promotion_code, count<=100000, prefix, code_length |
| GET | /coupons/batches/:batchId/export | coupon.generate | CSV |
| POST | /coupons/validate | coupon.validate (any) | B ValidateCouponDto: code, branch_id, order_id/lines, customer_id, reserve |
| POST | /coupons/redeem | coupon.redeem (any) | B RedeemCouponDto: code, order_id, customer_id ; header Idempotency-Key (8-100) |
| GET / PATCH | /coupons/:id | coupon.view (any) / coupon.manage | B UpdateCouponDto |
| POST / GET | /promotions | promotion.create / promotion.view (any) | B CreatePromotionDto ; Q ListPromotionsQueryDto |
| GET / PATCH / DELETE | /promotions/:id | promotion.view (any) / promotion.update | B UpdatePromotionDto (draft only; DELETE only a draft never published) |
| GET | /promotions/:id/definition , /approvals | promotion.view (any) | |
| POST / GET | /promotions/:id/versions | promotion.update / promotion.view (any) | |
| POST | /promotions/:id/versions/:versionId/rollback | promotion.rollback | B reason |
| POST | /promotions/:id/rules | promotion.update | B CreateRuleDto |
| DELETE | /promotions/:id/rules/:ruleId | promotion.update | |
| PUT | /promotions/:id/rules/:ruleId/conditions , /benefits | promotion.update | B {root} ; B {benefits[]} |
| PUT | /promotions/:id/schedule , /scope , /customer-scope , /limits , /tiers , /slots | promotion.update | B Replace*Dto |
| PUT | /promotions/:id/stacking | promotion.stacking.manage | B ReplaceStackingDto |
| POST | /promotions/:id/submit | promotion.submit | B note |
| POST | /promotions/:id/approve , /reject | promotion.approve | B comment ; reason |
| POST | /promotions/:id/approve-finance | promotion.approve.finance | B finance_justification_note |
| POST | /promotions/:id/publish , /pause , /resume , /archive | promotion.publish | B PublishPromotionDto ; PauseDto reason |
| POST | /promotions/:id/margin-simulation | promotion.simulate (any) | B branch_ids |
| POST / GET | /promotions/:id/simulations , /simulations/:simulationId | promotion.simulate (any) | B window_from, window_to (7..180 days), branch_ids, channels |
| GET | /promotions/:id/usage , /performance , /timeseries | promotion.report.view (any) | Q DateRangeQueryDto |
| GET | /promotions/:id/audit | promotion.audit.view (any) | Q page, limit |

## Error codes (body `{code, message}`; coupon refusals also carry `message_ar`)
422 business: PRM_CART_EMPTY, PRM_BRANCH_REQUIRED, PRM_NO_RULES, PRM_INCOMPLETE_DEFINITION, PRM_CONDITION_INVALID, PRM_BENEFIT_NOT_ALLOWED, PRM_TYPE_MISMATCH, PRM_VALUE_INVALID, PRM_PERCENT_OUT_OF_RANGE, PRM_BOGO_INVALID, PRM_BUNDLE_SLOT_INVALID, PRM_TIER_OVERLAP, PRM_LIMITS_REQUIRED, PRM_LIMIT_DUPLICATE, PRM_STACKING_INVALID, PRM_CONFLICT_INVALID, PRM_SCOPE_INVALID/REQUIRED, PRM_TARGET_REQUIRED, PRM_REFERENCE_NOT_FOUND, PRM_INVALID_PERIOD, PRM_WINDOW_ALREADY_PASSED, PRM_SIMULATION_REQUIRED, PRM_SIMULATION_WINDOW_INVALID, PRM_MARGIN_BREACH, PRM_MARGIN_CONFIRM_REQUIRED, PRM_MARGIN_OVERRIDE_REQUIRED, PRM_MARGIN_POLICY_*, PRM_FINANCE_JUSTIFICATION_REQUIRED, PRM_MANUAL_DISCOUNT_BLOCKED, PRM_DISCOUNT_CAP_EXCEEDED, PRM_EXCEPTION_INVALID, PRM_PROMOTION_NOT_FOUND, COUPON_CUSTOMER_REQUIRED, COUPON_DISABLED, COUPON_EXPIRED, COUPON_NOT_YET_VALID, COUPON_CUSTOMER_MISMATCH, COUPON_CUSTOMER_LIMIT, COUPON_MAX_TOO_LOW, COUPON_BATCH_COLLISION.
409: PRM_INVALID_STATE_TRANSITION, PRM_ACTIVE_IMMUTABLE, PRM_NOT_EDITABLE, PRM_CODE_DUPLICATE, PRM_VERSION_IN_PROGRESS, PRM_ALREADY_APPROVED, PRM_SAME_APPROVER, PRM_SELF_APPROVAL(_FORBIDDEN) (403), PRM_LIMIT_REACHED, PRM_ORDER_ALREADY_COMMITTED, PRM_EXCEPTION_DUPLICATE/DECIDED, COUPON_ALREADY_REDEEMED, COUPON_EXHAUSTED, COUPON_RESERVED, COUPON_CODE_DUPLICATE, IDEMPOTENCY_KEY_REUSED.
404: PRM_NOT_FOUND, PRM_ORDER_NOT_FOUND, PRM_BRANCH_NOT_FOUND, PRM_RULE_NOT_FOUND, PRM_VERSION_NOT_FOUND, PRM_SIMULATION_NOT_FOUND, PRM_APPLICATION_NOT_FOUND, PRM_ALERT_NOT_FOUND, PRM_VARIANCE_NOT_FOUND, PRM_EXCEPTION_NOT_FOUND, COUPON_NOT_FOUND, COUPON_BATCH_NOT_FOUND. 400: IDEMPOTENCY_KEY_INVALID.

## Jobs (`PromotionJobsService`, plain `setInterval`, off when `PRM_JOBS_DISABLED=true`)
* every 1 min: `lifecycle.runDue()` — scheduled -> active, active/paused/scheduled past `valid_to` -> expired, bumps ruleset.
* every 5 min: `coupons.expireDue()` — coupons past `valid_to` -> expired; releases reservations older than `reserved_until`.
* Simulations run in-process in the background (`void run()`), not on a timer. A restart mid-run leaves a `running` row (no resume).

## Wiring for the lead (I did NOT edit POS / CRM / accounting / app.module)

1. `app.module.ts`: import `PromotionsModule`. POS module: import `PromotionsModule` (it exports `PromotionsService`).
2. POS `recalcDiscounts` (where `syncVipDiscount` runs), inside the order lock and the same `trx`:
   ```ts
   const res = await this.promotions.applyToOrder(trx, orderId, { couponCodes, paymentMethod, userId });
   ```
   Soft-delete the order's active `pos_order_discounts` with `source='promotion'`, then insert one row per `res.discount_rows` item: `{ order_id, line_id: row.line_id, source: 'promotion', kind: 'amount', value: row.amount, amount: row.amount, reason: row.promotion_code, requested_by: userId }` (the table has no promotion_id column; put `promotion_code` in `reason_code`/`reason`, or add a column in a POS migration). Then spread as today. `res.suggested_lines` (free items to add), `res.hints` (next tier, missing bundle item), `res.points` (loyalty multiplier / bonus -> pass to LOY) and `res.coupons` (per-code validity) are for the UI / receipt.
3. VIP: call `applyToOrder` BEFORE `syncVipDiscount` and honour `res.vip`: if `res.vip?.suppress` remove the `vip_auto` row; if `res.vip?.applies` keep it. In `syncVipDiscount` the existing "non-stackable steps aside when another discount exists" test should ignore `source='promotion'` rows (the engine now decides that). `promotion_first` mode reproduces the old behaviour.
4. Final posting / payment that freezes the bill (`payable_total` set): `await this.promotions.commitOrder(trx, orderId, { userId })` in the same trx. It moves counters atomically, redeems coupons (key `order:<id>:coupon:<couponId>`), writes the budget ledger, makes the applications immutable, auto-pauses a used-up promotion and raises the 80% alert. Throws 409 `PRM_LIMIT_REACHED` if a limit was taken in the meantime (re-run `applyToOrder`). Offline orders: pass `{ offline: true }` — a variance row is written instead of failing.
5. Void / cancel / full refund: `await this.promotions.reverse(trx, orderId, reason, userId)`. Pending rows are dropped; committed rows are marked `reversed` with a negative `reversal` row, counters and the coupon are released.
6. Manual discount path (`discount-calc` / discounts service): before inserting a manual or comp discount call `await this.promotions.assertManualDiscountAllowed(trx, orderId, amount)`; it throws `PRM_MANUAL_DISCOUNT_BLOCKED` / `PRM_DISCOUNT_CAP_EXCEEDED` and returns `requires_approval` (mode `allow_with_approval`: ask a manager). UI helper: `GET /promotions/discount-capacity?order_id=`.
7. Customer attached or changed on the order: call `applyToOrder` again (customer-scoped promotions and VIP change).
8. Offline devices: `GET /promotions/sync?branch_id=` returns `ruleset_version`, settings and the branch's active `PromoDef[]`. The pure engine (`engine/engine.ts`) can be used on the device.
9. CRM: nothing to change. The engine reads `crm_customers`, `crm_customer_vip_status`, `crm_vip_tiers`, `crm_vip_discount_policies`, `crm_segments` (rules evaluated in JS: min/max spend, visits, health, vip tier, last order days; `branch_id` and `has_allergy` rules are ignored).
10. Accounting: free-item cost is booked as sales discount via the existing key `discount_promotions`. REQUEST for the LOY agent (only they edit `accounting.constants.ts`): add mapping key `promotion_expense` (debit promotion expense) so `prm_settings.free_item_accounting='promotion_expense'` can be used. Until then keep the default.
11. Seed order: 060 runs after 058; roles OWNER, GENERAL_MANAGER, BRANCH_MANAGER, SHIFT_SUPERVISOR, CASHIER, WAITER, CFO, HQ_ACCOUNTANT, ACCOUNTANT, AUDITOR must exist (the seed throws otherwise). There is no marketing role; grant `promotion.*` / `coupon.*` to it when it exists.

## Known gaps / honesty
* Not executed: `npm run build`, `npm run lint`, project jest, any HTTP / live API test. The module was type-checked with tsc strict against real knex / decimal.js typings but with stubbed Nest and class-validator; ESLint (type-checked rules) was not run, so expect a few lint findings to fix.
* The runtime services (`promotions.service.ts`, coupons, reports, simulation) were only type-checked, not run end-to-end. Only the engine (23 specs, with a local BigInt Decimal stand-in, not real decimal.js), the migration SQL and the raw SQL snippets were run.
* "CANON §9.9" text is not in the SRS file; precedence is derived (see Decisions).
* No `X-Ruleset-Version` response header interceptor (the version is in the body). No materialized view / performance export / refresh endpoint; reports query `prm_applications` live. No plan-limit (402) checks. No partial-return reversal (whole order only). `order_gross` is summed per application so cost/performance gross can double count orders with two promotions.
* VIP `matched_categories` scope is treated as whole order. Loyalty daily caps are left to LOY. Tax rate lookup uses `tax_rates.rate_value` (percent) of the latest non-cancelled rate for the item's tax group on the business date, ignoring country and branch overrides.
* Simulation: runs in process, at most 20000 orders, branch + channel filters only, margin impact = estimated discount (upper bound). A restart leaves a `running` row.
* Coupons are validated by code only (no QR / signed vouchers). Reservation applies to single-use codes only.
* Item cost for margin uses active menu recipes (branch copy first, else tenant); items without a complete cost are not margin-checked.
* The `consent`/anonymised customers are not special-cased.
