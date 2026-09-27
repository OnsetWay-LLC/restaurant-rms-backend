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
 * FR-INV-001 / FR-INV-002 — stock movement and balance permissions
 * (codes as defined in the SRS). Granted to OWNER only by default;
 * the OWNER can grant them to other roles.
 */
const PERMISSIONS = [
  {
    code: 'inv.movement.create',
    name: 'Create Stock Movements',
    owner_module: 'INV',
    description: 'Create stock movements and reversing movements.',
  },
  {
    code: 'inv.movement.view',
    name: 'View Stock Movements',
    owner_module: 'INV',
    description: 'View the stock movements ledger.',
  },
  {
    code: 'inv.balance.view',
    name: 'View Stock Balances',
    owner_module: 'INV',
    description: 'View computed stock balances.',
  },
];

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
        PERMISSIONS.map((permission) => permission.code),
      );

    if (permissionRows.length !== PERMISSIONS.length) {
      throw new Error('INV movement permissions were not all found');
    }

    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert(
        permissionRows.map((row) => ({
          role_id: ownerRole.id,
          permission_id: row.id,
          effect: 'allow',
        })),
      )
      .onConflict(['role_id', 'permission_id'])
      .merge({
        effect: 'allow',
      });
  });
}
