# K2_PRD — Production orders (FR-PRD-001..013)

Extends `recipes/recipe-production.*` additively. `POST /recipes/production` (+ preview/list/get/reverse) is unchanged.
Only visible change: `rcp_production_batches.yield_pct` is now NUMERIC(18,4) (returns "100.0000" instead of "100.00").

## Files (all in src/modules/recipes)
NEW: dto/production-orders.dto.ts, recipe-production-orders.{types,repository,service,controller}.ts, recipe-production-extras.service.ts (rework, config, report),
src/database/migrations/20261105110000_production_orders.ts, src/database/seeds/077_production_orders_permissions.ts.
EDITED: recipes.module.ts (imports AccountingModule; registers 4 controllers + 3 providers).

## Lifecycle
planned --start--> in_progress (pick list built, FEFO suggestion) --commit--> (still in_progress, committed_at set; stock moves HERE, BR-PRD-03)
--close--> closed --reopen--> in_progress. planned/in_progress-uncommitted --cancel--> cancelled.
commit delegates to `RecipeProductionService.create` with Idempotency-Key `prd-order:<id>` (FEFO consume + output batch); a committed order is undone with the existing `POST /recipes/production/:batchId/reverse`.
Variance: `(actual-planned)/planned*100`, NUMERIC(18,4), in base units. Tolerance precedence recipe > category (= recipe_type) > branch > tenant > system 5%.
Close: outside tolerance needs reason (409 VARIANCE_REASON_REQUIRED); material_defect needs a spoilage row with batch (409 BATCH_LINK_REQUIRED). Tolerance + source snapshot saved on the order (BR-PRD-11).
Financial impact = max(shortfall x planned unit cost, sum spoilage). JE: Dr per-reason GL key (waste_expense | inventory_adjustment) / Cr inventory_food, branch book = order branch, entry_type inventory, source prd:order:<id>:close:<n>. No branch / unmapped / posting failure -> journal_status=pending_gl_mapping, close still succeeds (BR-PRD-08). Overage posts nothing.
Reopen: mandatory reason, reversing JE (swapped lines, original marked reversed), history row; reclose re-runs everything.
Rework: value = source_qty x moving_avg_cost; > branch threshold (prd_settings, fallback tenant row, default 50) => pending_approval, else applied immediately. Applied = stock out (FEFO) + stock in target batch at the value; recovered value reduces `net_financial_impact` on the linked order (BR-PRD-10), no income posted.

## Endpoints (prefix /api/v1)
| Method | Path | Permission |
|---|---|---|
| GET/POST | recipes/production-orders | prd.order.view / prd.order.create (Idempotency-Key opt.) |
| GET | recipes/production-orders/:id | prd.order.view |
| POST | :id/start, :id/commit, :id/cancel, :id/pick-lines/:lineId/pick, :id/transfers | prd.order.create |
| DELETE | :id/transfers/:transferId | prd.order.create |
| POST/DELETE | :id/spoilage, :id/spoilage/:spoilageId | prd.spoilage.record |
| POST | :id/close | prd.order.close |
| POST | :id/reopen | prd.order.reopen |
| GET/POST | recipes/production-reworks, GET :id | view / prd.rework.create |
| POST | recipes/production-reworks/:id/approve, /reject | prd.rework.approve |
| GET | recipes/production-config/reasons, tolerances, settings | prd.order.view |
| POST | recipes/production-config/reasons, tolerances, settings; DELETE tolerances/:id | prd.config.manage |
| GET | recipes/production-reports/yield-trend?group_by=recipe|chef|station&period=day|week|month | prd.report.view |
Total 24 endpoints.

## Error codes
404 PRODUCTION_ORDER_NOT_FOUND, PICK_LINE_NOT_FOUND, SPOILAGE_NOT_FOUND, REWORK_NOT_FOUND, TRANSFER_NOT_FOUND, TOLERANCE_NOT_FOUND;
409 INVALID_ORDER_STATE, PICK_LIST_INCOMPLETE, VARIANCE_REASON_REQUIRED, BATCH_LINK_REQUIRED, REWORK_NOT_PENDING, ENTRY_ALREADY_REVERSED;
422 VARIANCE_REASON_INVALID, BATCH_NOT_CONSUMED_BY_ORDER, ITEM_NOT_CONSUMED_BY_ORDER, SPOILAGE_QTY_EXCEEDS_CONSUMED, PICKED_BY_NOT_FOUND, REASON_REQUIRED, REWORK_SAME_ITEM, TRANSFER_WAREHOUSE_MISMATCH, SCOPE_REF_REQUIRED, CATEGORY_KEY_REQUIRED, ACTUAL_OUTPUT_MISSING (+ all preview/plan codes of RCP: RECIPE_NOT_ACTIVE, NOT_PREP_RECIPE, INSUFFICIENT_STOCK...).

## Wiring / jobs
None required (no jobs). Owner supplies GL accounts for mapping keys waste_expense, inventory_adjustment, inventory_food in each branch book (already existing keys). No accounting.constants change.

## Known gaps
- FR-PRD-014 offline: out of scope (online-first).
- (Q2 closed the PIN gap: picked_by is now confirmed with the PIN, see the Q2 section below.)
- BR-PRD-02 manual batch override at pick time not built: commit uses the strategy of the order (FEFO by default, FIFO by setting; see Q2).
- "category" tolerance = recipe_type (no recipe category column exists).
- Credit side always inventory_food; actual output is recorded at commit (no separate edit; use reverse + new order).
- Reopen does not touch stock or transfers (warning LINKED_TRANSFERS_EXIST).
- Not compiled/linted/run: only a tsc stub check of the services (no errors reported there); prettier formatting unchecked.

---

# Q2_RECIPES_PRD (2026-11-09) - recipe names per language, can_approve, portion_uom_code, production settings, PIN, recipe export

Frontend request: briefs/962bce7a-recipes-requests.md (RCP v1.4 + v1.5). Migration `20261109200000_recipes_names_prd_settings`, seed `094`.
Everything is additive except the pick body (see BREAKING at the end).

## Files
NEW: src/database/migrations/20261109200000_recipes_names_prd_settings.ts, src/database/seeds/094_recipes_names_prd_settings_permissions.ts,
recipes/recipe-production-settings.service.ts, recipes/recipe-production-pin.service.ts, system-tools/data-io/recipe-export.ts.
EDITED (minimal, additive; originals in /tmp/orig_Q2): see briefs/Q2_EDITED_FILES.txt. Outside the recipes folder:
inventory/stock-movements/stock-movements.service.ts (optional `pick_strategy` on the production movement: `fifo` sorts the usable batches by receipt date; default unchanged = FEFO),
menu/menu-locale.service.ts (recipes added to syncPrimaryLanguage + missing_primary_names), system-tools/data-io/entity-engine.service.ts (recipes uses the new exporter),
system-tools/import/importers.n3.ts (optional `name_<lang>` columns in the recipes importer).

## 1. Names per language (request #1)
- `rcp_recipes.names` jsonb (backfilled `{<first menu language>: name}`); `name` stays = first language (search, sort, old clients).
- `POST /recipes` and `PATCH /recipes/:id` accept `name` and/or `names` with the SAME code as the menu (`MenuLocaleService.mergeTranslations`, max 150): only `menu_languages`, first language required, `null`/`""` removes, the PATCH sends only the changed language. Errors: 422 LANGUAGE_NOT_ENABLED, TEXT_TOO_LONG, INVALID_TRANSLATION, PRIMARY_NAME_REQUIRED; PATCH without name/names -> 422 NOTHING_TO_UPDATE.
- Returned (`name` + `names`, or `recipe_names` where the field is `recipe_name`): list and detail (r.*), `pending-approvals` (`recipe_names`), `GET /recipes/:id/cost` and every sub-recipe node (`recipe_names`), cost report rows, production batches and the production preview (`recipe_names`), production orders (`recipe_names`), spec card (`recipe_names`), notification params of `recipe.approval_pending / approved / rejected / substitute_pending / substitute_approved / substitute_rejected` (`recipe_names`).
- Branch copy copies `names`. List `search` also matches every language. When the owner changes the menu languages, `name` follows the new first language (hook in MenuLocaleService.syncPrimaryLanguage) and `missing_primary_names.recipes` is reported.
- Not changed: availability (auto-86) and allergen views still carry only `recipe_name`.

## 2. can_approve (requests #2, #3)
- `GET /recipes/:id` -> `open_version.can_approve`; also returned by the mutations that return a RecipeDetail (create, rename, archive, revert, delete-version, approve, branch-copy). Rule = `pending-approvals`: version `pending_approval`, role in kitchen-settings `approver_role_codes` at restaurant (tenant) scope, not the submitter. Otherwise false (also for a draft / no open version -> `open_version` null).
- `GET /recipes/:id/substitutes` and the substitute mutations -> each item `can_approve`: status `pending_approval`, approver role at tenant scope, not the user who added it.

## 3. portion_uom_code (request #4)
`VersionDetail.portion_uom_code` (null without a portion) on every VersionDetail (detail current/open version, `/versions/:vid`, ingredient mutations).

## 4. Production settings (FR-PRD-010 / BR-PRD-02)
`GET/POST /recipes/production-config/settings` (same paths). Row per branch (`branch_id`) or the restaurant row (`branch_id` null). POST is a patch: send only what changes; `null` clears.
| Field | Meaning |
|---|---|
| `pick_strategy` | `fefo` (earliest expiry first) / `fifo` (oldest receipt first); null = inherit restaurant row, else FEFO |
| `default_tolerance_pct` | 0 or more (no upper cap; DB check is now `>= 0`); stored as the `tenant` (or `branch`) row of prd_tolerances, so the BR-PRD-05 precedence is unchanged (recipe > category > branch > tenant > system 5%); null deletes it (back to 5) |
| `require_pick_pin` | PIN for the signed-in picker; null = default true |
| `rework_approval_threshold` | unchanged |
Reads return the raw values and `effective_pick_strategy`, `effective_require_pick_pin`, `effective_tolerance_pct`.
The strategy is applied to: the pick-list suggestion (snapshot saved on the order at start: `prd_orders.pick_strategy`), the commit of an order (uses the snapshot), the one-shot `POST /recipes/production` (setting of the warehouse branch) and the stock-out of a rework. Expired and blocked batches are still skipped by the stock engine.
Tolerance 0 means any variance is out of tolerance.

## 5. Picked-by PIN confirmation (BR-PRD-12)
`POST /recipes/production-orders/:id/pick-lines/:lineId/pick` body `{picked_qty?, picked_by?, pin?, override_note?}`.
- Mechanism reused from POS: `sec_users.pin_hash` (Argon2id, set with `POST /pos/auth/pin`), `PinService.verify` / `candidatesForBranch` (registered as a provider in RecipesModule; PosModule is not imported). No terminal is needed.
- `pin` is the PIN of `picked_by` (default: the caller). It is REQUIRED when `picked_by` is another user (shared kitchen device), and for the caller's own picks while `require_pick_pin` is on (default). Off = own picks need no PIN; picks for somebody else always need theirs.
- Checks in order: 422 PICKED_BY_NOT_FOUND, PICKED_BY_INACTIVE, PICKED_BY_NO_PIN, PICKED_BY_NOT_IN_BRANCH (order branch; a restaurant-wide assignment counts), PIN_INVALID_FORMAT (4-8 digits), 423 PIN_LOCKED (5 wrong PINs lock that user for 5 minutes; `locked_until`, `retry_after_seconds`), 401 INVALID_PIN (`attempts_left`). Missing pin -> 422 PIN_REQUIRED.
- Every attempt is logged in `prd_pin_attempts`; a good PIN resets the counter. `prd_pick_lines.pin_confirmed_at` (also `pin_confirmed_at` in the pick line JSON) shows which lines were confirmed.
- NEW endpoint `POST /recipes/production-config/pin-locks/:userId/reset` (permission `prd.pick.reset_lock`, OWNER/GENERAL_MANAGER/KITCHEN_MANAGER/BRANCH_MANAGER) clears the lock -> `{user_id, cleared}`.
- KITCHEN_MANAGER also gets `prd.config.manage` (seed 094) to change these settings.

## 6. Recipe export with ingredients (data-io)
- `GET /exports/recipes` (data-io entity `recipes`, xlsx/csv, permission rcp.recipe.view, branch scope) now uses its own exporter (`system-tools/data-io/recipe-export.ts`): sheet 1 = the headers of the recipes importer (recipe_type, name, menu_item_sku, output_item_sku, yield_qty, yield_uom_code, expected_yield_pct, total_input_qty, total_output_qty, portion_size, portion_uom_code, portion_tolerance_pct, notes, `ingredients` = `SKU:qty:UNIT:shrinkage;...`) + `name_<lang>` for the other menu language + status, version_no, version_status, branch_code, ingredient_count; sheet 2 "Ingredients" = one row per ingredient (recipe_name, version_no, line_no, ingredient_sku, ingredient_name, net_qty, uom_code, shrinkage_pct, gross_qty, base_qty, is_optional, notes). Version = current approved, else the open draft/pending one. Filters: branch_id, recipe_type, status (default: not archived). Capped at 20000 recipes (`truncated`).
- The file re-imports through the recipes importer (`ingredients` column; `name_<lang>` columns are now read too). Optional flags travel only in sheet 2 (the compact format cannot carry them).
- `GET /recipes/export` (rcp.recipe.export, CSV/JSON) is unchanged except JSON now has `names` (and the JSON import reads it).

## Migration / seed
- Migration 20261109200000: rcp_recipes.names (+backfill), prd_settings.pick_strategy + require_pick_pin, prd_tolerances check `>= 0`, prd_orders.pick_strategy, prd_pick_lines.pin_confirmed_at, table prd_pin_attempts. No new sequences. down() restores everything (the old `<= 100` tolerance check can fail on down if a tolerance above 100 exists).
- Seed 094: permission `prd.pick.reset_lock` + grants, `prd.config.manage` for KITCHEN_MANAGER, makes sure the restaurant prd_settings row exists. Needs seed 077 first.

## Wiring needed
None in POS/CRM/accounting/app.module. RecipesModule gets two providers + `PinService` (already edited).

## Known gaps / honesty
- Nothing was compiled, linted or run (no npm). A tsc stub harness only showed noise from unresolved packages, no property/syntax errors in the new code. Prettier formatting unchecked.
- A pick line is validated (404 PICK_LINE_NOT_FOUND) after the PIN check, so a request with a wrong lineId still logs one PIN attempt.
- FIFO is by `inv_batches.received_at`; unbatched stock is still taken last.
- (X1_REMAINING) BR-PRD-02 manual batch override at pick time is built - see section 7. The auto-86 availability view and the allergen views/matrix now carry `recipe_names` (and the availability view `menu_item_names`).
- (X1_REMAINING) A wrong `lineId` is now a 404 before any PIN attempt is logged.
- The recipes importer reads `name_<lang>` only when the file has such columns (the generated template does not list them).

## 7. Manual batch override at pick time (X1_REMAINING, BR-PRD-02)
`POST /recipes/production-orders/:id/pick-lines/:lineId/pick` accepts three more optional body fields (everything else unchanged):
| Field | Meaning |
|---|---|
| `batches` | `[{batch_id, qty}]` - the batches the cook took by hand (base quantity of the ingredient). Needs permission `prd.pick.override` in the order branch (403 `PICK_OVERRIDE_NOT_ALLOWED`). `[]` = go back to the suggestion. |
| `confirm_deviation` | must be `true` when the choice differs from the saved suggestion (else 409 `PICK_DEVIATION_NOT_CONFIRMED`, answer carries `suggested_batches`) |
| `allow_expired` | needed for a batch whose expiry date is before today (else 422 `BATCH_EXPIRED`); also needs a note |
Checks: batch exists for THIS ingredient (404 `BATCH_NOT_FOUND`), not blocked (409 `BATCH_BLOCKED`), the stock in the order warehouse covers `qty` (409 `INSUFFICIENT_BATCH_STOCK`), no duplicates (422 `PICK_BATCH_DUPLICATE`), total not above the line need (422 `PICK_BATCH_QTY_TOO_HIGH`), a deviation or an expired batch needs `override_note` of 3+ characters (422 `OVERRIDE_REASON_REQUIRED`). A batch that expires LATER than the first suggested one only adds a non-blocking text to the answer `warnings` array (BR-PRD-02 "warning, not blocking").
Audit: a `prd_status_history` row with action `pick_override` (item, batches, note) and the columns `prd_pick_lines.override_batches / override_allow_expired / override_by / override_at`; the pick line JSON returns them.
At commit the by-hand batches are consumed first (explicit batch through the stock engine; `InternalProductionInput.batch_id`), the rest of the line by the FEFO/FIFO strategy. Stock is re-checked by the engine at commit (409 `INSUFFICIENT_BATCH_STOCK` if it changed meanwhile).
Seed 098: permission `prd.pick.override` (OWNER, GENERAL_MANAGER, BRANCH_MANAGER, KITCHEN_MANAGER).
