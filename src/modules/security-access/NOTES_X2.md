# X2 - CFO role rules (security + accounting), 2026-11-11

## What existed before (inspected)
- Seed 043 (22 system roles) creates `CFO` (name "Chief Financial Officer") and never creates FINANCE_MANAGER. Seed 001 creates 10 early roles (no finance manager).
- Migration 20261024090000 (acc_entity_books) renamed FINANCE_MANAGER -> CFO only when CFO did not exist; otherwise it moved the users and only RETIRED the old role (inactive, archived_at set, is_system_role=false) - it was never deleted, and nothing handled a custom role named "Finance Manager" / the "(custom)" rename that seed 043 applies to a clashing name. Its down() renames CFO back to FINANCE_MANAGER. So a second finance-manager role could survive on live data.
- `CFO_ASSIGNED_BY_OWNER` (403) already existed in `assertAccountingRoleAuthority`; `ACCOUNTANTS_MANAGED_BY_CFO`, `ACCOUNTING_ROLE_SCOPE_INVALID` too.
- No rule that CFO is the only role. `POST /security/users` has no role field (roles are given only by `POST /security/users/:id/roles`), so there is nothing to enforce at user creation; the rule lives in the assignment path (+ DB trigger).
- The CFO role had NO `sec.*` permission: it could not create an accountant user, list roles, nor assign ACCOUNTANT/HQ_ACCOUNTANT (`POST /security/users/:id/roles` = `sec.user.update`). Also the non-escalation check (actor must already hold every permission of the role being assigned) needs CFO to be a superset of ACCOUNTANT / HQ_ACCOUNTANT.
- Accounting permissions the books flow uses (`acc.coa-mode.choose`, `acc.chart-of-accounts.view`, `acc.coa-consolidated.view`, `acc.branch-books.manage`, `acc.settings.configure`, `acc.accountants.manage`, posting rules, assets, tax...) were all already on CFO (seeds 043/044/090/100).

## What changed
| item | file |
|---|---|
| Helper `mergeFinanceManagerRoles(knex)` + `isFinanceManagerAlias(code,name)` (aliases: codes FINANCE_MANAGER, FINANCE_MGR, FINANCIAL_MANAGER, FIN_MANAGER, FINANCE; names "Finance Manager", "Financial Manager", "المدير المالي", "مدير مالي", "مدير المالية", optional "(custom)" suffix) | NEW `cfo-role.maintenance.ts` |
| Migration (idempotent): merges aliases into CFO; creates trigger `trg_sec_cfo_only_role` (BEFORE INSERT on sec_user_scope_assignments: CFO and any other active role can not coexist, SQLSTATE 23514 `CFO_MUST_BE_ONLY_ROLE`); down() drops the trigger only | NEW `migrations/20261111150000_x2_cfo_single_role.ts` |
| Seed 105: runs the merge again, grants CFO `sec.user.view/create/update`, `sec.scope.view`, `sec.permission.view`, and every allowed permission of ACCOUNTANT + HQ_ACCOUNTANT (superset) | NEW `seeds/105_x2_cfo_role_rules.ts` |
| Seed 043 calls the merge first inside its transaction (a re-seed can never leave/re-create a duplicate; if CFO is missing the alias is promoted to CFO) | EDITED `seeds/043_system_roles.ts` (2 additive hunks, CRLF kept) |
| Service: `assertCfoSingleRole` (422 `CFO_MUST_BE_ONLY_ROLE`, both directions), `assertCfoActorMayHandle` (403 `CFO_ASSIGNS_ACCOUNTANTS_ONLY`: a CFO who is not OWNER can assign/revoke only ACCOUNTANT / HQ_ACCOUNTANT), `assertNotSecondFinanceManager` (409 `CFO_ROLE_IS_UNIQUE` on create/clone/rename role). Wired into `assignRoleToUser`, revoke, `createRole`, `cloneRole`, `updateRole` | EDITED `security-access.service.ts` |
| Repository `getActiveRoleCodes(userId)` | EDITED `security-access.repository.ts` |

Merge algorithm: alias roles found -> if no CFO, the oldest alias (FINANCE_MANAGER first) is renamed to CFO -> for each active holder: OWNER holders are skipped (never lose OWNER; audited); other active roles of the user are closed (`effective_to=now`, audit `security.cfo.other_roles_closed` with ids) -> CFO tenant assignment inserted -> alias assignments closed -> children re-parented to NULL -> audit `security.role.merged_into_cfo` (id, code, name, moved users) -> role deleted (role permissions, field rules cascade). Existing CFO users that still hold other roles are only REPORTED (`security.cfo.other_roles_report`), not changed.

## Error codes
| code | http | where |
|---|---|---|
| CFO_ASSIGNED_BY_OWNER | 403 | existing, unchanged: only OWNER assigns/revokes CFO |
| CFO_MUST_BE_ONLY_ROLE | 422 | assigning CFO to a user with another active role, or any role to a CFO |
| CFO_ASSIGNS_ACCOUNTANTS_ONLY | 403 | CFO (not owner) tries another role |
| CFO_ROLE_IS_UNIQUE | 409 | creating/cloning/renaming a role into a second finance manager |
| ACCOUNTANTS_MANAGED_BY_CFO / ACCOUNTING_ROLE_SCOPE_INVALID | 403 / 422 | existing |

## Accountant flow (CFO token)
1. `POST /security/users` (sec.user.create) create the accountant user.  2. `GET /security/roles` (sec.permission.view) find ACCOUNTANT / HQ_ACCOUNTANT ids.  3. `POST /security/users/:id/roles` `{role_id, scope_type:'branch', scope_id:[branch]}` for ACCOUNTANT (exactly one branch) or `{scope_type:'tenant'}` for HQ_ACCOUNTANT.  4. `POST /accounting/books/:branchId/initialize`, `PATCH /accounting/books/:branchId` (chart mode, acc.coa-mode.choose).  5. `GET /accounting/books`, `GET /accounting/reports/consolidated`.

## Decisions / known gaps
- A later seed that adds a permission to ACCOUNTANT/HQ_ACCOUNTANT must also add it to CFO (or re-run seed 105 last); otherwise the CFO gets the generic escalation 403 when assigning that role. Verification SQL is in the test plan.
- CFO holds `sec.user.update`: it can PATCH any user's name/status (self-status change is blocked; the OWNER-protection of the service applies). Splitting that permission is out of scope.
- "One accountant per branch": the code requires each ACCOUNTANT assignment to target exactly ONE branch; it does not forbid two accountants on the same branch (open question for the owner).
- The trigger is a backstop: if the service check is bypassed, the API answers 500 with the DB message; normal flow returns the 422.
- Not run (no npm/DB): helper + seed type-checked against a knex stub only; SQL unverified on a live DB.
