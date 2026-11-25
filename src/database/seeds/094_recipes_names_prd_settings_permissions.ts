import type { Knex } from 'knex';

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
 * Q2_RECIPES_PRD (2026-11-09). Reserved seed 094. Idempotent; runs after 077.
 *  1. prd.pick.reset_lock - a manager clears the wrong-PIN lock of a cook
 *     (BR-PRD-12 PIN confirmation);
 *  2. prd.config.manage also for KITCHEN_MANAGER (FR-PRD-010: the kitchen
 *     manager sets the tolerance, pick strategy and PIN rule);
 *  3. the restaurant row of prd_settings exists (pick strategy empty = FEFO,
 *     PIN rule empty = on). Tolerance default stays 5 % until a tolerance is set.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'prd.pick.reset_lock',
    'Reset Pick PIN Lock',
    'Clear the wrong-PIN lock of a user who confirms production picks.',
  ],
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ['prd.pick.reset_lock', 'prd.config.manage'],
  GENERAL_MANAGER: ['prd.pick.reset_lock', 'prd.config.manage'],
  KITCHEN_MANAGER: ['prd.pick.reset_lock', 'prd.config.manage'],
  BRANCH_MANAGER: ['prd.pick.reset_lock'],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const [code, name, description] of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({
          code,
          name,
          description,
          owner_module: 'PRD',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'PRD', is_active: true });
    }

    for (const [roleCode, permissionCodes] of Object.entries(ROLE_GRANTS)) {
      const role = await trx<RoleRow>('sec_roles')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .where({ code: roleCode })
        .first();

      if (!role) continue;

      const codes = [...new Set(permissionCodes)];
      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', codes);

      if (rows.length !== codes.length) {
        throw new Error(
          `Q2 production permissions for ${roleCode} were not all found (run seed 077 first)`,
        );
      }

      await trx('sec_role_permissions')
        .withSchema(APP_SCHEMA)
        .insert(
          rows.map((row) => ({
            role_id: role.id,
            permission_id: row.id,
            effect: 'allow',
          })),
        )
        .onConflict(['role_id', 'permission_id'])
        .merge({ effect: 'allow' });
    }

    await trx.raw(`
      INSERT INTO ${APP_SCHEMA}.prd_settings (branch_id, rework_approval_threshold)
      SELECT NULL, 50
       WHERE NOT EXISTS (
         SELECT 1 FROM ${APP_SCHEMA}.prd_settings WHERE branch_id IS NULL)
    `);
  });
}
