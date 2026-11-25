# PPL — production planning and recipe change cycle (K3_PPL, wave 2)

Migration `20261105120000_planning_ppl.ts` (24 `ppl_*` tables, uuid keys, no sequences). Seed `078_planning_permissions.ts` (23 permissions + role grants).
Not verified by a real build: tsc was run only against stubs (0 type errors in the module), the pure engine (`bom-engine.ts`) was executed with a shim; no DB / eslint / prettier run.

## Files
planning.module.ts, planning.controllers.ts (4 controllers), planning.util.ts, bom-engine.ts (pure MRP + purchase constraints + sensory score), planning-config.service.ts, plans.service.ts, requirements.service.ts, scheduling.service.ts, execution.service.ts, recipe-change.service.ts, clarity.service.ts, planning-jobs.service.ts, dto/planning.dto.ts.
Services query with `knex.raw` (typed helper `q`) instead of separate repository classes.

## Wiring (lead): add `PlanningModule` to app.module.ts imports. Nothing else. No existing file was edited.

## Endpoints (prefix /api/v1; all `scope:'any'`; branch checked with DataScope)
Config `production-plans/config`: GET/PUT settings (ppl.settings.view/configure); GET item-params, PUT item-params/:itemId, GET recipe-params, PUT recipe-params/:recipeId, GET/PUT station-capacity, DELETE station-capacity/:id (view / ppl.config.manage).
Recipe change `production-plans/recipe-change-proposals`: GET/PUT settings/cfo-threshold; GET list; POST create; GET :id; PATCH :id (draft only); POST :id/actions/cancel; GET :id/cost-preview; POST :id/actions/evaluate-cost; POST :id/trial-batches; POST :id/sensory-evaluations; POST :id/approvals/chef (ppl.recipe_change.approve_chef); POST :id/approvals/cfo (approve_cfo); POST :id/training-sessions; POST :id/training-sessions/:sid/void; POST :id/actions/publish (ppl.recipe_change.publish, optional Idempotency-Key, body effective_date); POST :id/actions/rollback (ppl.recipe.rollback); GET :id/monitoring; POST :id/monitoring/extend; POST monitoring/evaluate.
Clarity `kitchen-clarity`: GET dashboard (ppl.clarity.view; station chef limited to own station unless ppl.clarity.view_branch); GET/POST waste-attributions, GET waste-attributions/unattributed (ppl.waste.attribute); GET alerts, POST alerts/:id/resolve (ppl.alert.view); GET/POST/PATCH improvement-actions (ppl.action.manage).
Plans `production-plans` (registered last): GET list; POST create (auto_suggest from 28-day production history, weekly = one line per day); GET :id; POST/PATCH/DELETE :id/lines; POST :id/actions/approve|freeze|cancel|close|revise; GET :id/snapshots; POST :id/requirements/calculate, GET :id/requirements; POST :id/suggestions/generate, GET :id/suggestions, POST :id/suggestions/:sid/dismiss|convert; POST/GET :id/schedule, PATCH :id/schedule/:slotId, GET :id/bottlenecks; POST :id/prep-sheets/generate, GET :id/prep-sheets, POST :id/prep-sheets/:sheetId/issue; POST :id/lines/:lineId/links, PATCH/DELETE :id/links/:linkId, POST :id/actions/sync-actuals, GET :id/plan-vs-actual.
Total about 74 routes.

## Error codes
PLAN_ALREADY_EXISTS 409, PLAN_FROZEN 409, PLAN_NOT_EDITABLE/NOT_DRAFT/NOT_APPROVED/NOT_FROZEN 409, SELF_APPROVAL_FORBIDDEN 403 (plan: only if strict_maker_checker), VALIDATION_ERROR 422 (unavailable recipe lines / past effective date), DEVIATION_NOTE_REQUIRED 422 (>30% from suggestion), RECIPE_UNAVAILABLE 422, CAPACITY_EXCEEDED 409 (resend confirm_overload=true), CHANGE_CYCLE_IN_PROGRESS 409, TRIAL_REQUIRED 409, COST_NOT_EVALUATED 409, SENSORY_NOT_PASSED 409, CHEF_APPROVAL_REQUIRED 409, TRAINING_REQUIRED 422, NOT_CURRENT_VERSION 409, NO_PREVIOUS_VERSION 422, RECIPE_HAS_OPEN_DRAFT 409, LINK_MISMATCH 422, LINK_EXISTS 409, BOM_TOO_DEEP 422.

## Decisions
- Plan: draft -> approved -> frozen -> closed (cancelled). Freeze copies the recipe tree (menu + prep producers, max 5 levels) into ppl_recipe_snapshots; explosion/scheduling use only the snapshot (BR-PPL-04). Edit of a frozen plan = 409 PLAN_FROZEN, use actions/revise (new linked draft).
- Net requirement per branch (stock = SUM inv_stock_movements of the branch + open PO lines + inbound transfers, only when the line unit = item base unit). Prep intermediates consume stock first, the rest is expanded.
- Suggestions: transfer from branches whose balance exceeds reorder_level first (setting prefer_transfer), then purchase with batch rounding, MOQ, shelf-life cap (never below the shortage), lead-time flag. Suggestions are records; `convert` stores the PO/transfer id the planner created. Real PO/transfer creation is NOT wired.
- CFO needed when abs(delta cost per unit %) > ppl_settings.cfo_cost_delta_threshold_pct (default 10).
- The proposal links an existing RCP draft/pending version (created with the normal RCP endpoints). Publish does the RCP approval in SQL (supersede current, approve version, cost snapshot, monitoring row) and is the only place the training gate is enforced. **The plain RCP `approve` endpoint is not gated**; to close the loophole add a check there (lead decision).
- Rollback cannot revive a superseded RCP version (DB trigger), so it creates a NEW version copying the previous one, and does the same for branch copies whose source_version_id = the rolled-back version, all in one transaction (BR-PPL-11). Spec cards are not copied.
- Publish of a head-office recipe records `pending_sync` rows for branch copies (information only; branch copies are not changed).
- Waste incidents = inv_stock_movements with movement_type='waste'. K4_QLT can reuse `ppl_waste_attributions.movement_id`.

## Jobs (daily timer, 15 min tick)
unfrozen-plan reminder alerts, scheduled publishes, release monitoring (critical after N consecutive days over threshold), yield-deviation alerts (3 periods < -5%), stale improvement-action escalation (30 days). Alerts live in `ppl_alerts` (no notification type added; wiring to NotificationsService is a later step).

## Dependency on K2_PRD
`ppl_execution_links.source_type='prd_order'` stores only a uuid (no FK). `sync-actuals` reads table `prd_production_orders` or `prd_orders` if it exists and has one of the columns actual_output_qty/actual_qty/output_qty/actual_output; otherwise the actual can be typed with a manual link. After K2 lands, confirm the real table/column names. RCP prep batches (`rcp_production_batches`) are read directly.

## Known gaps
No AI forecasting (PPL-001..003, out of scope); suggestions from history only. Margin impact for CFO is the food-cost % per channel from RCP costing. Auto PO/transfer document creation not wired. Item-level UOM conversions for incoming PO/transfer lines are skipped (base unit only). Prep sheet change notification is a flag (changed_after_issue, revision) not a push. Monitoring metric is yield_pct vs expected_yield_pct of the published version. Scheduled-publish failure retry is the next daily tick (no queue).
