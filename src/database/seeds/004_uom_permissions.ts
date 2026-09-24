import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface PermissionSeed {
  code: string;
  name: string;
  owner_module: string;
  description: string;
}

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
    const permissions: PermissionSeed[] = [
      {
        code: 'uom.category.view',
        name: 'View UOM Categories',
        owner_module: 'UOM',
        description: 'View unit-of-measure categories.',
      },
      {
        code: 'uom.category.create',
        name: 'Create UOM Category',
        owner_module: 'UOM',
        description: 'Create custom unit-of-measure categories.',
      },
      {
        code: 'uom.category.configure',
        name: 'Configure UOM Category',
        owner_module: 'UOM',
        description: 'Update or deactivate custom unit-of-measure categories.',
      },
      {
        code: 'uom.unit.view',
        name: 'View UOM Units',
        owner_module: 'UOM',
        description: 'View unit-of-measure units.',
      },
      {
        code: 'uom.unit.create',
        name: 'Create UOM Unit',
        owner_module: 'UOM',
        description: 'Create custom unit-of-measure units.',
      },
      {
        code: 'uom.unit.configure',
        name: 'Configure UOM Unit',
        owner_module: 'UOM',
        description: 'Update or deactivate custom unit-of-measure units.',
      },
    ];

    /*
     * Create or update UOM permissions.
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

    /*
     * Find OWNER role.
     */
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

    /*
     * Load newly created UOM permission IDs.
     */
    const permissionRows = await trx<PermissionRow>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn(
        'code',
        permissions.map((permission) => permission.code),
      );

    /*
     * Grant all UOM category permissions to OWNER.
     */
    const grants = permissionRows.map((permission) => ({
      role_id: ownerRole.id,
      permission_id: permission.id,
      effect: 'allow',
    }));

    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert(grants)
      .onConflict(['role_id', 'permission_id'])
      .merge({
        effect: 'allow',
      });
  });
}
