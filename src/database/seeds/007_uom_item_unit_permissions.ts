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

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    const permissions = [
      {
        code: 'uom.item-unit.view',
        name: 'View Item UOM Configuration',
        owner_module: 'UOM',
        description: 'View units configured for inventory items.',
      },
      {
        code: 'uom.item-unit.configure',
        name: 'Configure Item UOM',
        owner_module: 'UOM',
        description: 'Configure base and linked units for inventory items.',
      },
    ];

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

    const storekeeperRole = await trx<RoleRow>('sec_roles')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .where({
        code: 'STOREKEEPER',
      })
      .first();

    const permissionRows = await trx<PermissionRow>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn('code', ['uom.item-unit.view', 'uom.item-unit.configure']);

    const viewPermission = permissionRows.find(
      (permission) => permission.code === 'uom.item-unit.view',
    );

    const configurePermission = permissionRows.find(
      (permission) => permission.code === 'uom.item-unit.configure',
    );

    if (!viewPermission || !configurePermission) {
      throw new Error('UOM item-unit permissions were not found');
    }

    /*
     * OWNER can view and configure.
     */
    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert([
        {
          role_id: ownerRole.id,
          permission_id: viewPermission.id,
          effect: 'allow',
        },
        {
          role_id: ownerRole.id,
          permission_id: configurePermission.id,
          effect: 'allow',
        },
      ])
      .onConflict(['role_id', 'permission_id'])
      .merge({
        effect: 'allow',
      });

    /*
     * Requirement:
     * Storekeeper has view-only access.
     */
    if (storekeeperRole) {
      await trx('sec_role_permissions')
        .withSchema(APP_SCHEMA)
        .insert({
          role_id: storekeeperRole.id,
          permission_id: viewPermission.id,
          effect: 'allow',
        })
        .onConflict(['role_id', 'permission_id'])
        .merge({
          effect: 'allow',
        });
    }
  });
}
