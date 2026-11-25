import type { Knex } from 'knex';

import { mergeFinanceManagerRoles } from '../../modules/security-access/cfo-role.maintenance';

const APP_SCHEMA = 'app';

interface RoleRow {
  id: string;
  code: string;
}

interface PermissionRow {
  id: string;
  code: string;
}

/*
 * X2 (2026-11-11): CFO role rules. Reserved seed 105. Idempotent.
 * Must run after 043 (which replaces the permissions of every system role)
 * and after every seed that grants permissions to ACCOUNTANT / HQ_ACCOUNTANT.
 *
 * 1. exactly one finance-manager role: any leftover FINANCE_MANAGER /
 *    "Finance Manager" / "المدير المالي" role is merged into CFO again
 *    (the same helper as migration 20261111150000);
 * 2. the CFO appoints the branch accountants, so it needs the user screens:
 *      sec.user.view / sec.user.create / sec.user.update (create the
 *      accountant, assign ACCOUNTANT on one branch or HQ_ACCOUNTANT, revoke),
 *      sec.scope.view (list a user's assignments), sec.permission.view (the
 *      roles list). The service limits a CFO to the two accountant roles
 *      (CFO_ASSIGNS_ACCOUNTANTS_ONLY);
 * 3. a role can only be assigned by someone who already holds every
 *    permission it carries, so the CFO receives every allowed permission of
 *    ACCOUNTANT and HQ_ACCOUNTANT (no-op when it already has them).
 */
const CFO_EXTRA = [
  'sec.user.view',
  'sec.user.create',
  'sec.user.update',
  'sec.scope.view',
  'sec.permission.view',
];

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    await mergeFinanceManagerRoles(trx);

    const cfo = await trx<RoleRow>('sec_roles')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .where({ code: 'CFO' })
      .first();

    if (!cfo) {
      throw new Error('X2: the CFO role does not exist (run seed 043 first)');
    }

    const rows = await trx<PermissionRow>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn('code', CFO_EXTRA);

    if (rows.length !== CFO_EXTRA.length) {
      throw new Error('X2 permissions for CFO were not all found');
    }

    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert(
        rows.map((row) => ({
          role_id: cfo.id,
          permission_id: row.id,
          effect: 'allow',
        })),
      )
      .onConflict(['role_id', 'permission_id'])
      .merge({ effect: 'allow' });

    await trx.raw(
      `INSERT INTO ${APP_SCHEMA}.sec_role_permissions (role_id, permission_id, effect)
       SELECT DISTINCT ?::uuid, rp.permission_id, 'allow'
         FROM ${APP_SCHEMA}.sec_role_permissions rp
         JOIN ${APP_SCHEMA}.sec_roles r ON r.id = rp.role_id
         JOIN ${APP_SCHEMA}.sec_permissions p ON p.id = rp.permission_id
        WHERE r.code IN ('ACCOUNTANT', 'HQ_ACCOUNTANT')
          AND rp.effect = 'allow'
          AND p.is_active = true
       ON CONFLICT (role_id, permission_id) DO NOTHING`,
      [cfo.id],
    );
  });
}
