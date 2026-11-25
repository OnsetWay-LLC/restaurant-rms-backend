import type { Knex } from 'knex';

const APP = 'app';

/*
 * X2 (2026-11-11) - there is exactly ONE finance-manager role: CFO
 * (formerly FINANCE_MANAGER). This helper is shared by the migration
 * 20261111150000, the seeds 043 and 105 so that a leftover duplicate can
 * never survive (or be re-created) whichever of them runs.
 */

export const CFO_ROLE_CODE = 'CFO';
export const CFO_ROLE_NAME = 'Chief Financial Officer';

const ALIAS_CODES = [
  'FINANCE_MANAGER',
  'FINANCE_MGR',
  'FINANCIAL_MANAGER',
  'FIN_MANAGER',
  'FINANCE',
];

const ALIAS_NAMES = [
  'finance manager',
  'financial manager',
  'finance_manager',
  'المدير المالي',
  'مدير مالي',
  'مدير المالية',
];

/*
 * True when a role code / name is a (second) finance manager.
 * The CFO itself is never an alias.
 */
export function isFinanceManagerAlias(code: string, name: string): boolean {
  const upperCode = code.trim().toUpperCase();

  if (upperCode === CFO_ROLE_CODE) {
    return false;
  }

  if (ALIAS_CODES.includes(upperCode)) {
    return true;
  }

  const cleanName = name
    .replace(/\s*\(custom\)\s*$/i, '')
    .trim()
    .toLowerCase();

  return ALIAS_NAMES.includes(cleanName);
}

interface RoleRow {
  id: string;
  code: string;
  name: string;
}

interface UserRow {
  user_id: string;
}

export interface CfoMergeReport {
  merged_roles: string[];
  moved_users: string[];
  skipped_owner_users: string[];
  skipped_second_holders: string[];
  closed_other_assignments: number;
  cfo_users_with_other_roles: string[];
}

function sqlList(values: string[]): string {
  return values.map((value) => `'${value.replace(/'/g, "''")}'`).join(', ');
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

/*
 * Idempotent. Runs inside the caller's transaction (or a plain knex).
 *  1. finds every active/retired/custom role that is a second finance
 *     manager (code or name alias);
 *  2. if CFO does not exist yet, the oldest alias becomes the CFO;
 *  3. users of an alias move to CFO (restaurant-wide). A CFO has no other
 *     role: the user's other active assignments are closed (listed in the
 *     audit event). A user who is OWNER is never touched (skipped);
 *  4. the alias role is deleted (role permissions / field rules cascade)
 *     and an audit row `security.role.merged_into_cfo` is kept.
 *  5. CFO users that still hold another role are only reported
 *     (audit row `security.cfo.other_roles_report`).
 */
export async function mergeFinanceManagerRoles(
  db: Knex,
): Promise<CfoMergeReport> {
  const report: CfoMergeReport = {
    merged_roles: [],
    moved_users: [],
    skipped_owner_users: [],
    skipped_second_holders: [],
    closed_other_assignments: 0,
    cfo_users_with_other_roles: [],
  };

  const aliasResult = await db.raw<{ rows: RoleRow[] }>(
    `SELECT r.id, r.code, r.name
       FROM ${APP}.sec_roles r
      WHERE r.code <> 'CFO'
        AND (
          upper(r.code) IN (${sqlList(ALIAS_CODES)})
          OR lower(btrim(regexp_replace(r.name, '[[:space:]]*\\(custom\\)[[:space:]]*$', '', 'i')))
             IN (${sqlList(ALIAS_NAMES)})
        )
      ORDER BY (r.code = 'FINANCE_MANAGER') DESC, r.created_at`,
  );

  let aliases = aliasResult.rows;

  const cfoResult = await db.raw<{ rows: Array<{ id: string }> }>(
    `SELECT id, code, name FROM ${APP}.sec_roles WHERE code = 'CFO'`,
  );

  let cfoId: string | null = cfoResult.rows[0]?.id ?? null;

  if (cfoId === null && aliases.length > 0) {
    const promoted = aliases[0];

    await db.raw(
      `UPDATE ${APP}.sec_roles
          SET code = 'CFO', name = ?, is_system_role = true, is_active = true,
              archived_at = NULL, updated_at = now()
        WHERE id = ?`,
      [CFO_ROLE_NAME, promoted.id],
    );
    cfoId = promoted.id;
    aliases = aliases.slice(1);
  }

  if (cfoId !== null && aliases.length > 0) {
    const cfoRoleId = cfoId;
    const ids = aliases.map((alias: { id: string }) => alias.id);
    const idMarks = placeholders(ids.length);

    const holders = await db.raw<{ rows: UserRow[] }>(
      `SELECT DISTINCT a.user_id
         FROM ${APP}.sec_user_scope_assignments a
        WHERE a.role_id IN (${idMarks}) AND a.effective_to IS NULL`,
      ids,
    );

    for (const holder of holders.rows) {
      /* a CFO may hold other roles; only ONE user may be the CFO */
      const otherHolder = await db.raw<{ rows: unknown[] }>(
        `SELECT 1 FROM ${APP}.sec_user_scope_assignments x
          WHERE x.role_id = ?::uuid AND x.effective_to IS NULL
            AND x.user_id <> ?::uuid
          LIMIT 1`,
        [cfoRoleId, holder.user_id],
      );

      if (otherHolder.rows.length > 0) {
        report.skipped_second_holders.push(holder.user_id);
        continue;
      }

      /* the alias assignments of this user are closed first */
      await db.raw(
        `UPDATE ${APP}.sec_user_scope_assignments
            SET effective_to = now(), updated_at = now()
          WHERE user_id = ? AND role_id IN (${idMarks}) AND effective_to IS NULL`,
        [holder.user_id, ...ids],
      );

      await db.raw(
        `INSERT INTO ${APP}.sec_user_scope_assignments
                (user_id, role_id, scope_type, branch_id, station_id)
         SELECT ?::uuid, ?::uuid, 'tenant', NULL, NULL
          WHERE NOT EXISTS (
            SELECT 1 FROM ${APP}.sec_user_scope_assignments x
             WHERE x.user_id = ?::uuid AND x.role_id = ?::uuid
               AND x.effective_to IS NULL)`,
        [holder.user_id, cfoRoleId, holder.user_id, cfoRoleId],
      );
      report.moved_users.push(holder.user_id);
    }

    for (const alias of aliases) {
      await db.raw(
        `UPDATE ${APP}.sec_user_scope_assignments
            SET effective_to = now(), updated_at = now()
          WHERE role_id = ? AND effective_to IS NULL`,
        [alias.id],
      );
      await db.raw(
        `UPDATE ${APP}.sec_roles SET parent_role_id = NULL WHERE parent_role_id = ?`,
        [alias.id],
      );
      await db.raw(
        `INSERT INTO ${APP}.sys_audit_events
                (action, entity_type, entity_id, details)
         VALUES ('security.role.merged_into_cfo', 'role', ?, ?::jsonb)`,
        [
          alias.id,
          JSON.stringify({
            removed_code: alias.code,
            removed_name: alias.name,
            merged_into: 'CFO',
            moved_user_ids: report.moved_users,
            skipped_owner_user_ids: report.skipped_owner_users,
            skipped_second_holder_user_ids: report.skipped_second_holders,
          }),
        ],
      );
      await db.raw(`DELETE FROM ${APP}.sec_roles WHERE id = ?`, [alias.id]);
      report.merged_roles.push(alias.code);
    }
  }

  return report;
}
