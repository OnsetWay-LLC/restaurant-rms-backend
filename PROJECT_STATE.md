# Restaurant RMS Backend — Current Project State

Last updated: 2026-09-24

This file is a working snapshot of the current backend state.

It is not a replacement for the approved SRS.

If this file conflicts with the actual code or an approved requirement, inspect the source and report the mismatch before changing behavior.

# 1. Core Architecture

Backend:

- NestJS
- TypeScript
- Knex
- PostgreSQL

Database schema:

`app`

API prefix:

`/api/v1`

Primary architectural pattern:

Controller -> Service -> Repository -> PostgreSQL

Redis:

Planned only where appropriate later.

Not part of the current primary persistence architecture.

# 2. Tenancy / Provisioning

Current approved architecture:

- each restaurant instance has a separate PostgreSQL database
- restaurant operational tables do not require `tenant_id`
- Central Activation / Provisioning belongs to another company-wide service/team
- integration with that system will happen later

Do not rebuild activation/provisioning inside Restaurant-backend.

# 3. Language Decision

Backend language-specific handling was removed from current scope.

Current behavior:

- technical backend names are English
- data is stored as sent by frontend
- frontend owns UI language presentation

# 4. Authentication

Current authentication implementation includes:

- password authentication
- Argon2id password hashing
- JWT access flow
- refresh/session infrastructure
- login-attempt tracking
- Email OTP MFA challenge

Current MFA decision:

Email OTP

Do not replace with TOTP unless requirements change.

MFA is required when an active assigned role has `requires_mfa = true`.

# 5. RBAC / Authorization

RBAC core is implemented.

Permission decorator:

`RequirePermission(code, options)`

Supported scopes:

- tenant
- branch
- station

Rules:

- deny overrides allow
- default deny

Current main security tables include:

- `app.sec_users`
- `app.sec_roles`
- `app.sec_permissions`
- `app.sec_role_permissions`
- `app.sec_user_scope_assignments`

Additional security/session/MFA tables exist through migrations.

OWNER is a system role used for tenant-level administration.

Current development owner users can receive permissions through the OWNER role rather than direct per-user permission rows.

Fresh login/token is required after role/permission changes when authorization context must be refreshed.

# 6. Organization / Branches

Organization/branch foundation exists.

Branches are used in scope-aware authorization.

Restaurant-wide tenant scope grants broad restaurant access.

Branch-scoped assignments restrict access to specific branches.

# 7. Warehouses

Warehouse module is implemented and tested.

Status:

READY / STABLE

Do not redesign unless a new requirement or bug requires it.

# 8. Warehouse Supply Links

Warehouse supply-link functionality is implemented and tested.

Status:

READY / STABLE

Frontend contract is considered stable.

# 9. Inventory Item Foundation

A minimal inventory item master exists to support current inventory/UOM work.

Current table:

`app.inv_items`

Current core fields include:

- `id`
- `branch_id`
- `sku`
- `name`
- `base_uom_id`
- `requires_batch_tracking`
- `costing_method`
- `moving_avg_cost`
- `reorder_level`
- `reorder_qty`
- `reorder_uom_id`
- `status`
- timestamps

Current basic endpoints exist for:

- list items
- get item by ID
- create item

This is intentionally a foundation, not the full inventory domain.

Do not over-expand it outside approved requirements.

# 10. UOM Module — Overall Status

UOM module is currently the most recently completed module.

Status:

STABLE FOR FRONTEND INTEGRATION

Implemented areas:

- categories
- units
- base unit
- alternative units
- default operational units
- centralized conversion
- compound/multi-level units
- conversion factor revision/history core
- density
- density conversion
- quantity precision/rounding rules
- dual display configuration

Build and lint were clean after the latest UOM work.

# 11. UOM Categories

System categories include established examples such as:

- COUNT
- WEIGHT
- VOLUME

Custom category creation/update is supported.

System-defined categories are read-only.

Permissions:

- `uom.category.view`
- `uom.category.create`
- `uom.category.configure`

# 12. UOM Units

System and custom units are supported.

Core unit fields include:

- category
- code
- name
- symbol
- factor to category base
- decimal places
- allow fractional
- system-defined flag
- active flag

Known seeded examples include:

- KG
- G
- MG
- L
- ML
- PIECE
- DOZEN

Permissions:

- `uom.unit.view`
- `uom.unit.create`
- `uom.unit.configure`

# 13. Item UOM Links

Current table:

`app.uom_item_units`

Important fields include:

- `id`
- `item_id`
- `unit_id`
- `roles`
- `parent_item_unit_id`
- `level_order`
- `factor_to_parent`
- `factor_to_base`
- `decimal_places_override`
- `show_dual_display`
- `dual_display_unit_id`
- `effective_from`
- `effective_to`
- `revision_reason`
- `is_active`
- audit/timestamp fields

Allowed roles:

- base
- alternate
- purchase
- issue
- sale

One link may contain multiple roles.

Permissions:

- `uom.item-unit.view`
- `uom.item-unit.configure`

# 14. UOM Base Unit

Each inventory item must have one current base UOM link.

Base unit rule:

`factor_to_base = 1`

Base-unit changes are currently supported before stock-movement locking exists.

Pending integration:

`BASE_UNIT_LOCKED_HAS_MOVEMENTS`

This must be connected to the real stock-movement module when that module exists.

Do not create a fake movement table.

# 15. Alternative Units

Items may have alternative UOM links.

Rules include:

- factor must be greater than zero
- duplicate current link is rejected
- unit must be valid/active
- category compatibility rules apply

Alternative units are persisted in `uom_item_units`.

# 16. Default Purchase / Issue / Sale Units

Operational defaults are represented as roles on existing item-unit links.

Supported defaults:

- purchase
- issue
- sale

The same item-unit link may carry multiple roles.

A selected default unit must already be linked to the item.

Missing explicit purchase/issue defaults may fall back to base according to current service behavior.

# 17. Central Conversion

Central conversion endpoint exists.

Frontend must use backend conversion logic.

Backend handles:

- same-unit conversion
- direct factor conversion
- compound conversion path
- density-based WEIGHT <-> VOLUME conversion

Do not duplicate conversion formulas in React.

Permission:

`uom.convert.view`

# 18. Compound / Multi-Level Units

Multi-level hierarchy is implemented.

Important behavior:

- child link may point to `parent_item_unit_id`
- `factor_to_parent` is provided
- backend calculates cumulative `factor_to_base`
- hierarchy depth is constrained
- circular hierarchy is invalid

A hierarchy endpoint exists for frontend rendering.

# 19. Factor Revision / History

Factor revision logic is implemented.

Current intended behavior:

- if a factor has never been historically used, current version may be updated
- if historically used, old version is closed and a new version is created
- dependent hierarchy factors are recalculated where required

Historical stock-movement based protection becomes fully active once the real stock movement table exists.

Do not claim full posted-movement enforcement before that integration exists.

# 20. Density

Current table:

`app.uom_item_densities`

Density is item-specific.

Supported density sources include:

- manual
- lab_measured
- supplier_provided

Density is stored as a mass-unit / volume-unit relationship.

Current tested example:

Olive oil density configuration successfully enabled ML -> KG and KG -> ML conversion.

Density versioning logic is prepared for historical usage protection when real stock movements exist.

# 21. Density Conversion

Weight <-> Volume conversion through density is implemented and tested.

Confirmed behavior includes:

- volume -> weight
- weight -> volume
- `DENSITY_NOT_DEFINED` when an item lacks required density

Central conversion returns a conversion path indicating density use.

# 22. Rounding / Quantity Display

A centralized quantity display service exists.

Current rules:

- use unit decimal precision
- ROUND_HALF_UP behavior
- reject fractional quantity when a unit does not allow fractions

Do not silently round indivisible units to another integer.

# 23. Dual Display

Dual display configuration is implemented on item-unit links.

Fields:

- `show_dual_display`
- `dual_display_unit_id`

Confirmed tested behavior:

- enable dual display with another linked compatible unit
- reject enabled dual display without a dual unit
- disable dual display and clear the configured dual unit

# 24. UOM Frontend Contract

A stable frontend handoff contract has been prepared.

It includes:

- categories
- units
- item-unit configuration
- defaults
- hierarchy
- conversion
- factor revision/history
- density
- dual display
- expected validation/error behavior

Do not casually change these API contracts during unrelated work.

# 25. UOM Permissions Currently Used

Current UOM permission set:

- `uom.category.view`
- `uom.category.create`
- `uom.category.configure`
- `uom.unit.view`
- `uom.unit.create`
- `uom.unit.configure`
- `uom.item-unit.view`
- `uom.item-unit.configure`
- `uom.convert.view`

These permissions were verified on the OWNER role in the development database.

# 26. Current Pending Integration Points

These are known deferred integrations, not missing design decisions:

## Stock Movement integration

When real stock movements are implemented:

- enforce base-unit locking after posted movement
- activate full historical factor-use protection
- activate full density historical-use protection

## Audit

Broader centralized audit integration may be added when the audit mechanism/module is implemented.

## Redis

Caching may be added later where justified.

Do not add Redis merely to satisfy an architectural preference.

# 27. Current Code Quality State

Latest UOM work reached:

- `npm run build` -> clean
- `npm run lint` -> clean

Maintain this quality gate after each feature.

# 28. Current Frontend Collaboration State

Frontend is React and handled by another developer.

Stable backend modules should receive explicit frontend contracts.

UOM is ready for frontend integration.

Backend remains authoritative for:

- permissions
- conversions
- validation
- historical/version decisions
- database invariants

# 29. What Not To Reopen

Unless there is a real bug or requirement conflict, do not reopen:

- separate database per restaurant decision
- Email OTP MFA decision
- Argon2id decision
- RBAC architecture
- permission scope model
- warehouse architecture
- UOM architecture
- centralized conversion ownership
- current language decision

# 30. Recommended Next Session Procedure

At the beginning of a Claude Code session:

1. Read `CLAUDE.md`.
2. Read this file.
3. Inspect the actual repository.
4. Verify that this snapshot still matches the code.
5. Do not edit immediately.
6. Report mismatches.
7. Identify the next requirement from the approved SRS.
8. Continue incrementally.

The next backend module is not hard-coded in this snapshot.

Choose the next module from the approved SRS/current user priority after repository review.

Do not invent a next module solely from this file.

---

## Central Activation integration (2026-12-14)
Module `src/modules/central-activation` (product side of Central Activation, product code `RESTAURANT`; Central repo is read-only, never modified). `ACTIVATION_MODE=local|central` (default local).
- Migrations: `20261213120000_central_activation_core`, `20261213130000_central_license_limits_zero`. Seed `110_subscription_permissions` (`subscription.manage` -> OWNER).
- Product API (HMAC, `/api/v1/internal/v1`): health, mode, catalog (empty), tenants (provisioning, idempotent), tenants/:ref/provisioning, license (PUT), limits preview/enforce, usage, storage-usage, notifications, handoff/exchange (public, JWS typ `ow-handoff+jwt`, single-use jti, owner only, MFA kept).
- Outbound: CentralClient (OUT keys), CentralSyncService (license pull + usage report every ~5 min), SubscriptionController (`/subscription/*`).
- Global LicenseReadOnlyGuard (423 LICENSE_READ_ONLY, central+enforce only). User seat limit enforced (`ENTITLEMENT_EXCEEDED`).
- Auth: `AuthService.loginByHandoff`, `POST /auth/set-initial-password` (only when no password).
- Known: Central `actor.tenant_user_id` is integer, RMS ids are UUID -> derived integer sent. First branch not auto-created. Product not yet registered at a real Central (needs `activation:product` + 4 ACTIVATION_* keys); tested with simulated signed requests (provisioning, handoff, limits, usage, license push all OK).
- Frontend contract: `docs/Central_Activation_Frontend_Contract_AR.md`.
