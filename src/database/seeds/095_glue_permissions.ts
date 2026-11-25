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
 * Z1_GLUE (2026-11-09): permissions of the wiring settings / status screen.
 * Reserved seed 095. Idempotent; a role that does not exist is skipped.
 * The other Z1 endpoints reuse existing permissions (drc.reservation.manage,
 * drc.settings.manage, acc.cost_center.manage, org.cost_center.manage).
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'glue.settings.view',
    'View Wiring Settings',
    'View the switches of the cross-module wiring (numbering, posting rules, cost centres, ratings, DRC auto-cancel).',
    'SYS',
  ],
  [
    'glue.settings.manage',
    'Manage Wiring Settings',
    'Change the switches of the cross-module wiring and run the repair actions.',
    'SYS',
  ],
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ['glue.settings.view', 'glue.settings.manage'],
  GENERAL_MANAGER: ['glue.settings.view', 'glue.settings.manage'],
  CFO: ['glue.settings.view', 'glue.settings.manage'],
  ACCOUNTANT: ['glue.settings.view'],
  HQ_ACCOUNTANT: ['glue.settings.view'],
  AUDITOR: ['glue.settings.view'],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const [code, name, description, ownerModule] of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({
          code,
          name,
          description,
          owner_module: ownerModule,
          is_active: true,
        })
        .onConflict('code')
        .merge({
          name,
          description,
          owner_module: ownerModule,
          is_active: true,
        });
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
        throw new Error(
          `Z1_GLUE permissions for ${roleCode} were not all found`,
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
