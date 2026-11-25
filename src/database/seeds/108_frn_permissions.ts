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
 * FRN (2026-11-12): franchise royalty permissions. Seed 108. Idempotent.
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'frn.view',
    'View Franchise Royalty',
    'See the royalty rates, the settings and the royalty runs.',
    'FRN',
  ],
  [
    'frn.settings.manage',
    'Manage Franchise Royalty Setup',
    'Set the royalty % of a franchise branch and the two accounts.',
    'FRN',
  ],
  [
    'frn.run.manage',
    'Calculate Franchise Royalty',
    'Calculate or delete a draft royalty run of a branch and month.',
    'FRN',
  ],
  [
    'frn.run.post',
    'Post Franchise Royalty',
    'Post a royalty run to the books, or reverse a posted one.',
    'FRN',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  CFO: ALL,
  HQ_ACCOUNTANT: ['frn.view', 'frn.run.manage'],
  ACCOUNTANT: ['frn.view'],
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

      if (!role) continue;

      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', permissionCodes);

      if (rows.length !== permissionCodes.length) {
        throw new Error(`FRN permissions for ${roleCode} were not all found`);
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
