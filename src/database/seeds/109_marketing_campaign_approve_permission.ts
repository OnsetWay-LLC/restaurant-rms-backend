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
 * B23 (2026-12-08): approving a marketing campaign. Idempotent; a role that
 * does not exist is skipped.
 *  - marketing.campaign.approve : approve a draft campaign so it can be
 *                                 scheduled or launched (never the creator).
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'marketing.campaign.approve',
    'Approve Campaigns',
    'Approve a draft campaign before it is scheduled or launched (not your own).',
  ],
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ['marketing.campaign.approve'],
  GENERAL_MANAGER: ['marketing.campaign.approve'],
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
          owner_module: 'MKT',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'MKT', is_active: true });
    }

    for (const [roleCode, permissionCodes] of Object.entries(ROLE_GRANTS)) {
      const role = await trx<RoleRow>('sec_roles')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .where({ code: roleCode })
        .first();

      if (!role) {
        continue;
      }

      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', permissionCodes);

      if (rows.length !== permissionCodes.length) {
        throw new Error(`B23 permissions for ${roleCode} were not all found`);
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
  });
}
