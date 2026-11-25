# W4_TRF_WHS — transfers / approvals additions (2026-11-04)

Migration `20261104130000_trf_whs_wave.ts`, seed `072_trf_whs_wave_permissions.ts`.
Everything below is OFF / neutral by default: with no new configuration the
existing approvals, transfers and stock movements behave exactly as before.

## What was built

| FR / BR | What | Where |
|---|---|---|
| FR-TRF-004 / BR-TRF-04 | Value tiers on approval levels: `apr_policy_levels.min_amount/max_amount` (optional per level, in `PUT /approvals/policies`). A transfer snapshots `estimated_value` (requested qty x item weighted-average cost) at submit; only levels whose range contains it apply, renumbered 1..n. A level without a range always applies. | `approvals.service.ts` `resolveFor()`, `transfers/trf-settings.service.ts` |
| FR-TRF-005 / BR-TRF-05 | Mandatory parent-branch level for a transfer between two different branches: manager (role codes in `trf_settings.parent_approval_role_codes`, default `BRANCH_MANAGER`) of the SOURCE branch signs last. Snapshot in `trf_transfers.parent_approval_roles` at submit. Switch: `trf_settings.require_parent_approval` (default **false**). Works with a policy, with no policy (the old permission step becomes level 1) and with "approval off". | same |
| FR-TRF-016 / BR-TRF-14 | Escalation job (15 min tick, `trf-jobs.service.ts`, plain setInterval). Approvals: reminder to the current approvers after 24h, to `trf.escalation.receive` holders after 48h. Variances (rejected qty with no RTV/WOF): `trf.variance.classify` holders after 72h, general manager after 7d ("critical"). Idempotent through `trf_escalation_log`; `resolved_at` is filled when the item leaves the list (time to resolve = resolved_at - escalated_at). Existing notification types are reused (`transfer.pending_approval`, `transfer.variance_to_classify`) with `params.reason` = "Waiting Nh" etc., so no frontend type change. | `trf-escalation.service.ts` |
| FR-TRF-017/018/019, BR-TRF-11/12 | Pricing policy (`actual_cost` default or `markup_percent` 0..100, restaurant-wide or per branch pair; pair wins) and an explicit Due-To / Due-From sub-ledger `trf_intercompany_entries`: one row per goods-issue between two different branches (a null branch = head office), price snapshot at issue (never recalculated). Report nets returns (RTV, at the issue price) and write-offs (WOF) per `trf_settings.variance_bearer` (source / destination / split). Settle endpoint. | `trf-pricing.service.ts`; hook = 1 call in `transfer-vouchers.service.ts` `issueGoods` |
| FR-TRF-025 | Recurring transfers from a template (daily / weekly / monthly), `auto_submit` option, run-now, failures written on the schedule (`last_error`). Each run is an ordinary draft (+submit) so availability + approvals apply. Acts as the schedule creator. | `trf-recurring.service.ts` |
| FR-TRF-028 | Suggestions from open reorder alerts: destination = first active warehouse of the alert branch; source = first active warehouse supply link (by priority) with available stock (stock - reservations - open transfer reservations); qty = max(level - current, reorder_qty). Convert -> one draft transfer per source/destination pair; dismiss; auto-expire when the alert resolves. | `trf-suggestions.service.ts` |

## Endpoints (all new, prefix /api/v1/transfers)

| Method | Path | Permission | Body / query |
|---|---|---|---|
| GET | settings | trf.settings.view (tenant) | - |
| PATCH | settings | trf.settings.configure (tenant) | require_parent_approval, parent_approval_role_codes[], escalation_enabled, approval_remind_after_hours, approval_escalate_after_hours, variance_escalate_after_hours, variance_escalate_2_after_hours, variance_bearer, recurring_enabled, suggestions_enabled |
| GET | pending-variances | trf.pending_variance.view (any) | ?branch_id |
| POST | escalations/run | trf.settings.configure | - (runs the job now) |
| GET | pricing-policy | trf.pricing_policy.view | - |
| PUT | pricing-policy | trf.pricing_policy.configure | pricing_method, markup_percent?, source_branch_id?+destination_branch_id? |
| DELETE | pricing-policy/:id | trf.pricing_policy.configure | 204 |
| GET | intercompany | trf.intercompany.view | ?status=open\|settled &branch_id |
| POST | intercompany/:id/settle | trf.intercompany.settle | note? (204) |
| GET/POST | recurring | trf.recurring.view / manage | name, template_id, frequency, weekday?, day_of_month?, start_on, end_on?, auto_submit? |
| PATCH/DELETE | recurring/:id | trf.recurring.manage | - |
| POST | recurring/:id/run | trf.recurring.manage | - |
| GET | suggestions | trf.suggestion.view | ?status |
| POST | suggestions/generate | trf.suggestion.manage | - |
| POST | suggestions/convert | trf.suggestion.manage | suggestion_ids[] |
| POST | suggestions/:id/dismiss | trf.suggestion.manage | 204 |

Changed existing route: `PUT /approvals/policies` levels accept optional `min_amount` / `max_amount` (additive). Transfer detail/list rows now also carry `estimated_value` and `parent_approval_roles` (additive); `approval.levels` of a transfer reflects the effective chain.

## Error codes (new)
`TRF_SETTINGS_MISSING`, `ESCALATION_HOURS_INVALID`, `UNKNOWN_ROLE`, `PRICING_SCOPE_INVALID`, `MARKUP_REQUIRED`, `BRANCH_NOT_FOUND`, `PRICING_POLICY_NOT_FOUND`, `INTERCOMPANY_ENTRY_NOT_FOUND`, `RECURRING_NOT_FOUND`, `TEMPLATE_NOT_FOUND`, `START_IN_THE_PAST`, `END_BEFORE_START`, `WEEKDAY_REQUIRED`, `DAY_OF_MONTH_REQUIRED`, `SUGGESTION_NOT_FOUND`, `SUGGESTION_NOT_OPEN`, `APPROVAL_LEVEL_RANGE_INVALID`.

## Decisions
- Default of the parent-branch rule is OFF (the brief: no behaviour change without config). The owner turns it on with one PATCH.
- A user who signs level N cannot sign level N+1 (existing ALREADY_SIGNED rule): with the rule on and no policy, the source-branch manager cannot be both the standard approver and the parent-branch approver.
- Tier boundaries: `min_amount <= value < max_amount`. If all tiered levels are skipped and there is no extra level, the transfer is auto-approved (same as "approval off").
- Source branch null (restaurant-level warehouse) + parent rule: GENERAL_MANAGER and OWNER are added to the level roles.
- Money: 4 decimals stored, report values 4 decimals.

## Known gaps (honest)
1. **No accounting change.** The Due-To / Due-From and the transfer-price markup are a sub-ledger/report only. The journal entry between books is still the existing one at cost (current accounts 1108/2105 via PostingService). Posting the markup/margin needs a mapping key (e.g. `intercompany_transfer_margin`) in `accounting.constants.ts` which only the LOY agent may edit -> follow-up. FR-TRF-019 variance routing "count error -> suspense account" is not added (existing behaviour: write-off -> waste_expense).
2. Escalation "missing approver for a level -> auto-escalate to the general manager" is covered only by the 48h timer, not instantly at submit.
3. Suggestions use `moving_avg_cost`-free logic (qty only); blocked/expired batches are not excluded from the source availability.
4. The cross-branch approval and the tiers are evaluated at submit; later config changes never touch a waiting request (as the SRS requires).
5. Reservations (FR-INV-010) do not yet reduce the availability check of transfers/submit (see inventory-wave/NOTES.md).
6. Not unit-tested / not run: type-checked with a stub harness only (no npm). Migration SQL not executed.

## Wiring
None required: `TransfersModule` registers the new controller/services/job; `InventoryWaveModule` is added to `app.module.ts` (one import + one array entry). `TransfersService.onModuleInit` registers the approvals-inbox loader for `trf_transfer`.
