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
 * System tools (2026-11-03): backup / restore is OWNER only. Exports and
 * imports reuse the view / create permissions of the module they touch, so
 * they need no new permission. Runs after 065.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'system.backup.manage',
    'Manage Backups and Restore',
    'Create, download, delete and restore full data backups and set the nightly backup. Owner only.',
  ],
  [
    'system.audit.view',
    'View System Audit Log',
    'View the audit trail of exports, imports, backups and restores.',
  ],
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ['system.backup.manage', 'system.audit.view'],
  GENERAL_MANAGER: ['system.audit.view'],
  AUDITOR: ['system.audit.view'],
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
          owner_module: 'SYS',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'SYS', is_active: true });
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
          `System tools permissions for ${roleCode} were not all found`,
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
