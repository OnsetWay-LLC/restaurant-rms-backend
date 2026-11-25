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
 * G1_WALLET_GEO (2026-11-10). Runs after 096. One new permission:
 *  - marketing.geo.passes: list the issued wallet passes, void / reactivate one or many,
 *    force a refresh of every pass.
 * Everything else reuses the permissions of seed 085 (marketing.geo.view / manage) and
 * marketing.provider.manage (SMS / WhatsApp provider settings and test sends).
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'marketing.geo.passes',
    'Manage Wallet Passes',
    'List issued Apple / Google wallet passes, void or reactivate them and force a refresh.',
  ],
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ['marketing.geo.passes'],
  GENERAL_MANAGER: ['marketing.geo.passes'],
  BRANCH_MANAGER: ['marketing.geo.passes'],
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
        throw new Error(`${roleCode} role was not found`);
      }

      const codes = [...new Set(permissionCodes)];
      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', codes);

      if (rows.length !== codes.length) {
        throw new Error(
          `Geo wallet permissions for ${roleCode} were not all found`,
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
  });
}
