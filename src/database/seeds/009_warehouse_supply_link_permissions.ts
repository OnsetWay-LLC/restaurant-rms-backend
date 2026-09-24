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

interface PermissionSeed {
  code: string;
  name: string;
  owner_module: string;
  description: string;
}

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    const permissions: PermissionSeed[] = [
      {
        code: 'inv.warehouse_supply_link.view',
        name: 'View Warehouse Supply Links',
        owner_module: 'INV',
        description: 'View supply links between warehouses.',
      },
      {
        code: 'inv.warehouse_supply_link.create',
        name: 'Create Warehouse Supply Link',
        owner_module: 'INV',
        description: 'Create a supply link between two warehouses.',
      },
    ];

    /*
     * Create or update permissions.
     */
    for (const permission of permissions) {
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

    const ownerRole = await trx<RoleRow>('sec_roles')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .where({
        code: 'OWNER',
      })
      .first();

    if (!ownerRole) {
      throw new Error('OWNER role was not found');
    }

    const permissionRows = await trx<PermissionRow>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn(
        'code',
        permissions.map((permission) => permission.code),
      );

    if (permissionRows.length !== permissions.length) {
      throw new Error('Warehouse supply-link permissions were not found');
    }

    /*
     * OWNER can view and create supply links.
     */
    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert(
        permissionRows.map((permission) => ({
          role_id: ownerRole.id,
          permission_id: permission.id,
          effect: 'allow',
        })),
      )
      .onConflict(['role_id', 'permission_id'])
      .merge({
        effect: 'allow',
      });
  });
}
