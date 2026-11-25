# security-access - W5 additions (SEC)

Existing files untouched except `security-access.module.ts` (new providers/controller registered; CRLF kept). New files: `security-advanced.controller.ts`, `field-security.service.ts`, `field-security.interceptor.ts`, `sod.service.ts`, `sod.interceptor.ts`, `role-matrix.service.ts`, `sec-route.ts`, `dto/security-advanced.dto.ts`. Tables in migration 20261104140000: `sec_field_permissions`, `sec_sod_rules`, `sec_sod_actions`, `sec_sod_violations`.

## Endpoints (prefix /api/v1/security)
| method path | permission | notes |
|---|---|---|
| GET field-permissions/resources | sec.permission.view | registry of protectable resources and the route prefixes they cover |
| GET field-permissions?resource&role_id | sec.permission.view | |
| POST field-permissions | sec.field_permission.configure | `{resource, field_name, role_id, access: hidden\|masked\|read_only, note?}`; 409 FIELD_PERMISSION_EXISTS; 422 FIELD_RESOURCE_UNKNOWN / FIELD_RULE_OWNER_EXEMPT |
| PATCH / DELETE field-permissions/:id | sec.field_permission.configure | 404 FIELD_PERMISSION_NOT_FOUND |
| GET sod-rules | sec.permission.view | |
| POST sod-rules | sec.sod_rule.configure | see rule types below; 409 SOD_RULE_CODE_EXISTS; 422 SOD_RULE_INVALID |
| PATCH / DELETE sod-rules/:id | sec.sod_rule.configure | |
| GET sod-violations?rule_code&outcome&actor_user_id | sec.audit.view | blocked and warned attempts |
| GET sod-conflicts | sec.audit.view | active users who hold both permissions of an active `permission_pair` rule |
| GET role-matrix?format=json\|csv\|xlsx | sec.permission.view | permission x role, direct grants only (FR-SEC-029) |

## Field level security (real enforcement)
Global interceptor `FieldSecurityInterceptor`. For a request whose route matches a registered resource (hr.employee `/hr/employees`, hr.payroll `/hr/payroll-runs`, crm.customer `/customers`, inv.item `/inventory/items`, pur.supplier `/purchasing/suppliers`, acc.account `/accounting/accounts`, pos.order `/pos/orders`, sec.user `/security/users`) the user's roles (all assignments) are matched against the rules; most restrictive wins (hidden > masked > read_only):
- `hidden`: the JSON key is removed at any depth of the response; writing it -> 403 `FIELD_NOT_WRITABLE {fields}`.
- `masked`: string values become `****xx` (last 2 chars when longer than 6), other values `****`; writing -> 403.
- `read_only`: readable, writing -> 403.
OWNER is exempt (and rules for OWNER are refused). Rules are cached 30 s in memory (the cache is dropped on change by the writing node). The field name is a plain JSON key (`salary`, `national_id`), so it applies to every nested object with that key inside the covered routes.
Not covered: exports (system-tools) and routes outside the registry; extend `FIELD_RESOURCES` for more. Inherited roles are not expanded (rules match the assigned role ids).

## Segregation of duties (real enforcement)
Global `SodInterceptor` + `SodService`. Rule types:
1. `same_document`: `action_a` and `action_b` are `"METHOD /route"` strings as declared in the controllers (param names do not matter: `/:id` and `/:invoiceId` are equal). After a successful action A the user is remembered for that document (`sec_sod_actions`: first route param, or the `id` of the response for creates). Before action B the same user on the same document is refused with 403 `SOD_VIOLATION {rule_code}` (mode `block`) or only recorded (mode `warn`). Every hit is stored in `sec_sod_violations` and in the audit log (`security.sod.violation`, severity critical/warning).
2. `permission_pair`: one user (via `POST /security/users/:id/roles`) or one role (via `PUT /security/roles/:id/permissions`, allow entries) may not end up with both permissions. Same 403/warn behavior. `GET sod-conflicts` finds existing violations.
Seeded rules (migration), all `is_active=false` so nothing changes until enabled: JE_CREATE_APPROVE, PINV_CREATE_APPROVE, PINV_APPROVE_POST. Enable with `PATCH /security/sod-rules/:id {"is_active":true}`.
Limits: markers exist only for actions performed after the rule was activated; role permission set uses direct role grants (parent role inheritance is not expanded for the pre-check; `sod-conflicts` uses the full effective context); markers are not cleaned.

## Audit wiring (AUD-008)
All writes under `/security` are recorded automatically by the audit interceptor of system-tools (role/user create-update-delete, role permission replacement with `permissions_added/removed`, user-role assign/revoke with the assignment list before/after, unlock, password change (secrets redacted), field-permission and SoD rule changes). `/security/mfa/*` is excluded.
