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
 * FR-INV-007 — stock counts (SRS codes). Team lead: no variance
 * threshold, so posting always needs inv.count.approve.
 * OWNER: all. STOREKEEPER: create + record counts.
 */
const PERMISSIONS = [
  {
    code: 'inv.count.create',
    name: 'Create Stock Counts',
    owner_module: 'INV',
    description: 'Start and cancel stock counts.',
  },
  {
    code: 'inv.count.update',
    name: 'Record Stock Counts',
    owner_module: 'INV',
    description: 'Enter counted quantities.',
  },
  {
    code: 'inv.count.approve',
    name: 'Approve Stock Counts',
    owner_module: 'INV',
    description: 'Approve and post stock counts (adjustments).',
  },
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: PERMISSIONS.map((permission) => permission.code),
  STOREKEEPER: ['inv.count.create', 'inv.count.update'],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const permission of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({
          ...permission,
          is_active: true,
        })
        .onConflict('code')
        .merge({
          name: permission.name,
          owner_module: permission.owner_module,
          description: permission.description,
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
        throw new Error(`${roleCode} role was not found`);
      }

      const permissionRows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', permissionCodes);

      if (permissionRows.length !== permissionCodes.length) {
        throw new Error(
          `INV count permissions for ${roleCode} were not all found`,
        );
      }

      await trx('sec_role_permissions')
        .withSchema(APP_SCHEMA)
        .insert(
          permissionRows.map((row) => ({
            role_id: role.id,
            permission_id: row.id,
            effect: 'allow',
          })),
        )
        .onConflict(['role_id', 'permission_id'])
        .merge({
          effect: 'allow',
        });
    }
  });
}
