# Restaurant RMS Backend — Claude Working Instructions

## 1. Project Identity

This repository is an existing Restaurant RMS backend project.

This is a continuation of an active codebase. Do not treat it as a greenfield project.

Primary stack:

- NestJS
- TypeScript
- Knex
- PostgreSQL
- PostgreSQL schema: `app`
- Global API prefix: `/api/v1`

Redis may be introduced later only where it is justified by an actual requirement or performance need.

Do not introduce SQLite, WASM databases, or an alternative primary persistence layer.

## 2. Architecture

Preserve the existing architecture and naming conventions.

Default backend layering:

Controller -> Service -> Repository -> PostgreSQL

Responsibilities:

### Controller
- Routes
- HTTP method/status behavior
- Guards
- Permission decorators
- Params/query/body extraction
- DTO binding

### Service
- Business rules
- Domain validation
- Cross-repository orchestration
- Application-level error mapping

### Repository
- Knex/PostgreSQL access
- Transactions
- Persistence queries

### DTO
- Input validation
- Request contract

Do not bypass these layers without a concrete reason already supported by the codebase.
Avoid circular module dependencies.
Prefer explicit TypeScript and Knex types.
Do not use `any` unless there is no reasonable typed alternative.

## 3. Source of Truth

Priority order:

1. Approved project SRS / requirements files
2. Existing migrations and database constraints
3. Existing stable backend contracts
4. Existing code behavior
5. New implementation recommendations

Before implementing a requirement:

1. Read the relevant SRS section.
2. Inspect the existing code.
3. Inspect relevant migrations/seeds.
4. Inspect relevant controller/service/repository/DTO/types.
5. Identify any project-specific adaptation.
6. Implement only what is required.

Do not silently invent requirements.

If the SRS conflicts with an already approved project architecture decision, explicitly identify the conflict before changing code.

## 4. Tenancy and Provisioning

Each restaurant instance uses its own PostgreSQL database.

Inside the restaurant instance database, do not add `tenant_id` to operational tables merely because an SRS example uses tenant-oriented architecture.

Central Activation / Provisioning is owned by another company system/team and will be integrated later.

Do not rebuild or redesign provisioning inside this backend.

## 5. Language Decision

Backend language-specific fields were removed from the current scope.

Use English technical field names.

Store user-facing data as sent by the frontend unless a requirement explicitly defines transformation.

Do not introduce `name_ar` / `name_en` patterns unless a future approved requirement explicitly requires them.

## 6. Authentication and Security

Current authentication decisions are established.

### Passwords
- Argon2id

### MFA
- Email OTP challenge
- Do not replace with TOTP / Authenticator unless explicitly requested.

### Login flow
Normal login may return a challenge token when MFA is required.

MFA is required when any active role assignment requires MFA.

### Authorization
Authorization is permission-based.

Existing decorator:

`RequirePermission(code, options)`

Supported scopes:

- `tenant`
- `branch`
- `station`

Authorization rules:

- deny overrides allow
- default deny when no matching permission exists

Do not create a parallel authorization model.

## 7. RBAC Model

Existing security model includes:

- users
- roles
- permissions
- role permissions
- user scope assignments
- sessions
- login attempts
- refresh-token history
- MFA challenge/enrollment-related security tables

Current table naming uses plural names, for example:

- `app.sec_users`
- `app.sec_roles`
- `app.sec_permissions`
- `app.sec_role_permissions`
- `app.sec_user_scope_assignments`

Do not assume singular table names.

When adding permissions:

- seed the permission
- assign it to the correct role
- require a fresh login/token when authorization context must be refreshed

## 8. Database Rules

Use PostgreSQL schema:

`app`

Follow the existing Knex migration style.

For new database changes:

- create a new migration
- preserve already-applied migrations
- add DB constraints where they enforce real invariants
- keep service validation as well when useful

Do not:
- drop the database
- reset all migrations
- delete tables
- edit production data
- rewrite historical migrations

unless the user explicitly approves the operation and the environment is known to be disposable.

## 9. Existing Completed / Stable Areas

Do not redesign these modules during unrelated work.

Current completed or stable areas include:

- Authentication core
- Email OTP MFA
- RBAC / permission authorization
- Organization / branch foundation
- Warehouses
- Warehouse supply links
- Inventory item foundation
- Units of Measure (UOM)

The UOM module currently includes:

- UOM categories
- UOM units
- item base unit
- alternative units
- default purchase / issue / sale units
- centralized conversions
- compound / multi-level units
- conversion factor revision/history core
- density configuration
- weight <-> volume density conversion
- rounding rules
- dual display settings

The UOM API contract is considered stable for frontend integration.

Do not casually change its routes or payload shapes.

## 10. UOM-Specific Invariants

Important established UOM rules:

- every inventory item has one base unit
- base unit factor is `1`
- alternate factors must be positive
- item-unit links may carry multiple roles
- roles may include: `base`, `alternate`, `purchase`, `issue`, `sale`
- compound hierarchy supports multiple levels
- backend calculates compound `factor_to_base`
- central conversion logic is backend-owned
- frontend must not duplicate conversion math
- density is item-specific
- density supports WEIGHT <-> VOLUME conversion
- quantity rounding uses ROUND_HALF_UP
- indivisible units must reject fractional quantity instead of silently rounding it
- dual display configuration is stored on the item-unit link

Pending integration points:

- base-unit lock after posted stock movement
- historical factor protection based on actual posted stock movements
- density revision protection based on actual posted stock movements

These become fully active when the stock movement module/table exists.

Do not create fake stock movement tables only to satisfy these checks.

## 11. Development Workflow

Work incrementally.

For each feature:

1. Understand the requirement.
2. Inspect the relevant files.
3. Explain briefly what will change and why.
4. Make the smallest correct implementation.
5. Run:
   - `npm run build`
   - `npm run lint`
6. Test the API behavior.
7. Confirm the requirement is covered.
8. Only then continue.

Do not declare a feature complete while build or lint fails.

## 12. Editing Rules

Before editing:

- read the actual file
- inspect related implementations
- search for existing utilities/types/services
- preserve current conventions
- preserve working behavior

Do not:

- perform unrelated refactors
- rename stable APIs without need
- introduce speculative abstractions
- add infrastructure not required by the SRS
- remove working functionality to simplify implementation
- overwrite unrelated local changes

When changing several parts of one file, prefer a complete coherent edit rather than fragmented inconsistent patches.

## 13. Git Safety

This repository may be local-only.

Before substantial changes:

- inspect `git status`
- inspect existing local changes
- avoid destructive commands

Do not run these without explicit user approval:

- `git reset --hard`
- `git clean -fd`
- `git push --force`
- history rewriting commands

GitHub remote is optional and may be added later.

Local Git history should still be treated as the recovery mechanism.

## 14. Secrets

Never expose, print, commit, upload, or copy secrets.

Do not read or modify secret files unless the user explicitly asks and there is a clear reason.

Sensitive examples:

- `.env`
- database passwords
- API secrets
- SMTP secrets
- private keys
- `jwt-private.pem`

Never commit a private key.

## 15. Frontend Handoff

When a backend module becomes stable, produce a frontend contract containing:

- HTTP method
- endpoint
- permission
- path/query params
- request body
- response
- validation
- error codes
- frontend behavior

Keep stable contracts stable.

The frontend is React and is developed separately.

The backend is authoritative for:

- permissions
- conversions
- business validation
- persistence rules
- historical/versioning decisions

## 16. Testing Style

For API testing, provide exact Postman-ready information:

- method
- full URL
- headers/auth requirements
- JSON body
- expected success status
- expected error status/code

Prefer real IDs already present in the current development database when they are visible from the current session.

Do not invent database IDs.

## 17. Security Review

Do not leave security review until final deployment.

When work reaches security-sensitive behavior such as:

- auth/session behavior
- MFA
- authorization
- broad API exposure
- deployment security

flag the relevant point for security teammate review.

Do not block unrelated implementation unnecessarily.

## 18. Communication Style

The user is the backend developer.

Another developer handles the React frontend.

Be direct and implementation-focused.

Explain why a decision is needed, but avoid unnecessary theory while coding.

When the user asks for copy/paste-ready code, provide complete coherent code.

Never assume a feature is missing until the codebase has been inspected.

## 19. First Action in a New Claude Session

Before modifying code:

1. Read this file.
2. Read `PROJECT_STATE.md`.
3. Inspect the actual repository.
4. Compare repository state with `PROJECT_STATE.md`.
5. Report any mismatch before making changes.

Do not modify code during the initial project-understanding pass unless the user explicitly asks for an edit.

## Requirements Source

Primary requirements file:

`docs/requirements/ONSEWAY_RMS_SRS_v6_final (1).md`

Before implementing any feature, read the relevant requirement section from this file.

If the SRS conflicts with an approved project adaptation documented in PROJECT_STATE.md, do not silently revert the project. Report the conflict first.
