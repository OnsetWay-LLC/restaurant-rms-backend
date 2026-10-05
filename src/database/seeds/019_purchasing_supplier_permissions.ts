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
 * FR-PUR-001 — supplier master (SRS codes).
 * OWNER: all. ACCOUNTANT + STOREKEEPER: view (pick the supplier on a
 * receipt, see supplier accounts).
 */
const PERMISSIONS = [
  {
    code: 'pur.supplier.view',
    name: 'View Suppliers',
    owner_module: 'PUR',
    description: 'View suppliers.',
  },
  {
    code: 'pur.supplier.create',
    name: 'Create Suppliers',
    owner_module: 'PUR',
    description: 'Create suppliers.',
  },
  {
    code: 'pur.supplier.update',
    name: 'Update Suppliers',
    owner_module: 'PUR',
    description: 'Edit suppliers and change their status.',
  },
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: PERMISSIONS.map((permission) => permission.code),
  ACCOUNTANT: ['pur.supplier.view'],
  STOREKEEPER: ['pur.supplier.view'],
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
        throw new Error(`PUR permissions for ${roleCode} were not all found`);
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
