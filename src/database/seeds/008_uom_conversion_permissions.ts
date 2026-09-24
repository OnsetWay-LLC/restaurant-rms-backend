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
    const permission = {
      code: 'uom.convert.view',
      name: 'Use UOM Conversion',
      owner_module: 'UOM',
      description: 'Preview and execute UOM conversions.',
    };

    /*
     * Create / update permission.
     */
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

    /*
     * Get OWNER role.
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
     * Get new permission.
     */
    const permissionRow = await trx<PermissionRow>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .where({
        code: 'uom.convert.view',
      })
      .first();

    if (!permissionRow) {
      throw new Error('uom.convert.view permission was not found');
    }

    /*
     * Grant permission to OWNER.
     */
    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert({
        role_id: ownerRole.id,
        permission_id: permissionRow.id,
        effect: 'allow',
      })
      .onConflict(['role_id', 'permission_id'])
      .merge({
        effect: 'allow',
      });
  });
}
