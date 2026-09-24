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
    await trx('sec_permissions')
      .withSchema(APP_SCHEMA)
      .insert({
        code: 'inv.item.configure',
        name: 'Configure Inventory Items',
        owner_module: 'INV',
        description: 'Configure inventory item master data.',
        is_active: true,
      })
      .onConflict('code')
      .merge({
        name: 'Configure Inventory Items',
        owner_module: 'INV',
        description: 'Configure inventory item master data.',
        is_active: true,
      });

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

    const permission = await trx<PermissionRow>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .where({
        code: 'inv.item.configure',
      })
      .first();

    if (!permission) {
      throw new Error('inv.item.configure permission was not found');
    }

    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert({
        role_id: ownerRole.id,
        permission_id: permission.id,
        effect: 'allow',
      })
      .onConflict(['role_id', 'permission_id'])
      .merge({
        effect: 'allow',
      });
  });
}
