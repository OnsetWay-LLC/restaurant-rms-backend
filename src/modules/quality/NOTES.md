# QLT (K4_QLT) - quality, waste, HACCP, trace/recall, staff meals, complaints, compliance, variance

Migration `20261105130000_quality_qlt.ts`, seed `079_quality_permissions.ts`. Nothing was compiled or run (no npm/network): only a syntax/unused-symbol pass with a stub tsc harness. Run `npm run build && npm run lint` first.

## Files
`quality.module.ts`, `quality.controllers.ts` (11 controllers), `quality-jobs.service.ts`, `dto/quality.dto.ts`, `common/{quality.util,quality-audit.service,quality-settings.service}.ts`, `alerts/quality-alerts.service.ts`, `sod/sod.service.ts`, `waste/waste.service.ts`, `haccp/haccp.service.ts`, `trace/trace.service.ts`, `holds/holds.service.ts`, `meals/meals.service.ts`, `complaints/complaints.service.ts`, `compliance/compliance.service.ts`, `variance/variance.service.ts`.

## Endpoints (prefix /api/v1/quality)
| Method | Path | Permission | Notes |
|---|---|---|---|
| GET/PUT | settings | qlt.settings.view / configure | thresholds (variance %, repeat waste, complaint pattern, compliance, HACCP grace) |
| GET | waste-reasons?active_only | qlt.waste_reason.view | |
| POST/PUT | waste-reasons, waste-reasons/:id | qlt.waste_reason.configure | code, name_ar/en, stages[] |
| GET/PUT | waste-policy | qlt.waste_policy.view / configure | body branch_id? (omit = default), approval_threshold |
| GET/POST | waste-logs | qlt.waste_log.view / create | POST body: branch_id, warehouse_id, batch_id, stage, reason_code, qty (item base unit), location_id?, production_order_id?, production_ref_type?, notes?, client_generated_id? (offline replay). Value NEVER accepted. |
| GET | waste-logs/:id | view | |
| POST | waste-logs/:id/actions/approve / reject / void | qlt.waste_log.approve / approve / void | reject, void body {reason}; DELETE -> 409 WASTE_LOG_CANNOT_BE_DELETED |
| GET/POST/PUT | haccp/templates(/:id) | haccp_check.view / haccp.configure | |
| GET/POST/PUT | haccp/control-points(/:id) | same | min_temp/max_temp critical limits |
| POST | haccp/temperature-logs | qlt.haccp_check.create | corrects_log_id for corrections |
| GET | haccp/temperature-logs?branch_id&control_point_id&status&from&to&format=csv | qlt.haccp_check.view | chronological; csv returns {csv} |
| GET | haccp/temperature-logs/:id | view | PUT/PATCH/DELETE -> 409 READING_IMMUTABLE |
| GET | trace/batches/:id/forward?depth | qlt.traceability.view | orders, productions, other uses, state consumed/not_consumed, has_more |
| GET | trace/orders/:id/backward?line_id&depth | qlt.traceability.view | source batches + supplier |
| GET/POST | batch-holds | batch_hold.view / create | body batch_id, reason |
| GET | batch-holds/:id, :id/affected-orders, menu-items/:menuItemId/check?branch_id | view | |
| POST | batch-holds/:id/actions/release / escalate / close | release / escalate / close | release+close need note/reason; DELETE -> 409 HOLD_CANNOT_BE_DELETED |
| GET/POST | staff-meals | staff_meal.view / create | kind staff_meal\|hospitality\|complimentary |
| GET | staff-meals/report?month=YYYY-MM&branch_id | view | by kind and registering user |
| GET | staff-meals/:id | view | |
| POST | staff-meals/:id/actions/approve / reject / void | approve / approve / void | |
| GET/PUT | staff-meal-limits | view / qlt.staff_meal_limit.configure | |
| GET/POST | complaints | complaint.view / create | |
| GET | complaints/:id, :id/trace | view / traceability.view | |
| POST | complaints/:id/actions/investigate / close | qlt.complaint.resolve | close body {resolution_note?, compensation?{warehouse_id,item_id,qty}} |
| POST/GET | recipe-compliance-checks(/:id) | recipe_compliance.create / view | |
| GET | recipe-compliance-index | recipe_compliance.view | per recipe version and per cook |
| GET | variance?branch_id&date&status | qlt.variance.view | |
| POST | variance/actions/compute | qlt.variance.compute | {branch_id,date} |
| GET | cost-allocation?branch_id&from&to ; cost-allocation/compare?branch_ids=a,b&from&to | qlt.cost_allocation.view | |
| GET | segregation-rules | qlt.segregation_rule.view | |
| PUT | segregation-rules/:id ; segregation-rules/bulk | qlt.segregation_rule.configure | bulk disable needs confirm=true + reason |
| GET | alerts?status&severity&branch_id&event_type | qlt.alert.view | severity then newest first |
| GET/PUT | alerts/rules, alerts/rules/:id | view / configure | enable, severity, escalate_after_minutes |
| POST | alerts/:id/actions/acknowledge | qlt.alert.acknowledge | stops escalation |

## Error codes
422 VALIDATION_ERROR (reason not in catalogue or stage not allowed, inactive employee, critical complaint without resolution_note, recipe incomplete, bad limits), 422 INSUFFICIENT_BATCH_QTY, 403 SEGREGATION_OF_DUTIES_VIOLATION, 403 FORBIDDEN (branch outside scope in cost allocation/variance), 403 SCOPE_OUT_OF_BOUNDS (records), 409 READING_IMMUTABLE, WASTE_LOG_CANNOT_BE_DELETED, HOLD_CANNOT_BE_DELETED, HOLD_ALREADY_ACTIVE, WASTE_NOT_PENDING, WASTE_NOT_APPROVED, MEAL_NOT_PENDING, MEAL_NOT_APPROVED, RECALL_MUST_BE_CLOSED, ALERT_ALREADY_ACKNOWLEDGED, 404 *_NOT_FOUND.

## Decisions
- Waste value = qty x batch.unit_cost (fallback item moving_avg_cost when the batch has none). Stock leaves through `StockMovementsService.postInternalAdjustment(movement_type 'waste')` per shelf, explicit batch; void = `postInternalReversal` (journal reversed by inventory). So no separate journal entry here.
- Threshold: qlt_waste_policy branch row, else default row (branch_id NULL, 50.0000 seeded), else 50.
- Segregation: 4 rules seeded (waste_log, staff_meal, batch_hold on; complaint OFF). Creator == actor and rule on and branch not exempt -> 403; otherwise through with `self_approved/self_released/self_resolved = true`. Rules are evaluated at action time so enabling a rule affects only still-pending records (no retroactive change).
- Hold = inv_batches.is_blocked (already excluded from FEFO/issues). A hold on an already-blocked batch records was_already_blocked and does not unblock on release. A closed recall keeps the batch blocked.
- Recall list is stored (qlt_recall_affected) from the forward trace (BR-QLT-09). No separate qlt_traceability_link table: the trace is computed live from inv_stock_movements.batch_id + pos_line_stock_movements + rcp_production_batches (equivalent, no double bookkeeping).
- Staff meals: items are inventory items (FEFO issue through `postDocumentMovement`, source_type qlt_staff_meal). Daily limit = count per person per day; monthly = value per person per month; staff_meal subject = employee, other kinds subject = registering user. First meal inside limits is approved at once; beyond -> pending_approval (stock untouched).
- Variance: theoretical = sent active POS lines x recipe base_qty/yield (branch recipe first, else chain recipe); actual = -sum(qty_signed) of issue/waste movements of the branch whose local day (branch timezone_code) matches; documented = approved waste logs + staff meals; unexplained = variance - documented. needs_review when |pct| > settings threshold (or no theory and unexplained > 0). Recompute replaces the day.
- Cost allocation categories: waste (not production-linked), production_loss (waste logs linked to a production order), unexplained_variance (positive part), staff_meals/hospitality/complimentary, as % of COGS (sum of pos_line_stock_movements.total_cost of the period). If COGS = 0 or no variance run in the period -> insufficient_data with Arabic message.
- Alerts: rules table (severity, escalate_after_minutes, enabled). critical default escalates after 15 min to restaurant-wide holders of qlt.alert.configure; the original stays open. Disabled rule -> nothing created, source record unaffected.
- NOTIFICATION types added to notification-types.ts (additive): qlt.alert_critical|warning|info, qlt.approval_pending, qlt.approval_result. Frontend must render them.

## Jobs (plain setInterval, QualityJobsService)
every minute: escalate due alerts; every 5 min: HACCP overdue warnings (interval + grace, one open alert per control point) and yesterday's variance for each active branch whose local day is over.

## Wiring needed (lead)
1. POS add-line / send (BR-QLT-08): inject `HoldsService` (import `QualityModule`, exported) and call `await holds.checkMenuItem(menuItemId, branchId)`; if `on_hold` throw `ConflictException({code:'ITEM_ON_HOLD', message:'...'})`. Not done (POS is out of scope).
2. PUR receiving QC (FR-QLT-001 alert): when rejected qty > 20% of an item call `QualityAlertsService.raise(trx,{eventType:'receiving_reject_high',branchId,title,...})`. Supplier scorecard poor x3: event `supplier_poor`.
3. KDS: waste from the kitchen screen can call POST waste-logs with client_generated_id.
4. PRD (K2): `production_order_id` + `production_ref_type='prd_order'` are accepted without FK; cooking waste of a rcp production batch links automatically (`rcp_production`).
5. app.module.ts: one import + one array entry for QualityModule (done, recorded in EDITED_FILES).
6. Run migration then seed 079. Accounting keys: none needed.

## Known gaps
- FR-QLT-001 receiving inspection with quality_spec and FR-QLT-008 scorecard already exist in PUR; only the alert hook is missing.
- Staff meals take inventory items, not menu dishes (no recipe expansion). POS voided-as-waste (pos_waste_log) is not part of documented variance.
- Branch-scoped users: hold/trace by batch are not branch filtered except trace order rows (scope applied); holds list is restaurant-wide.
- No SSE channel of its own; alerts reach users through the notifications module (which has SSE).
- Compliance "scheduled" checks have no scheduler; only the flag. Recipe compliance shift link (SHF) is the optional cook_employee_id.
- Temperature sensors: `source='sensor'` accepted; no device integration.
- Unverified: all code (not compiled, no live DB). Lint risks: raw SQL results typed by cast, knex `.select<T[]>` typings.
