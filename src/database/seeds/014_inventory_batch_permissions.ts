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
 * FR-INV-003 / FR-INV-004 — batches and FEFO.
 * inv.batch.view and inv.movement.override_fefo are SRS codes.
 * inv.batch.block and inv.settings.configure are project codes
 * (the SRS defines no endpoint/permission for them).
 * Granted to OWNER only by default.
 */
const PERMISSIONS = [
  {
    code: 'inv.batch.view',
    name: 'View Batches',
    owner_module: 'INV',
    description: 'View batches, expiry dates and batch balances.',
  },
  {
    code: 'inv.batch.block',
    name: 'Block Batches',
    owner_module: 'INV',
    description: 'Block or unblock a batch so it cannot be issued.',
  },
  {
    code: 'inv.movement.override_fefo',
    name: 'Override FEFO',
    owner_module: 'INV',
    description: 'Issue from a specific batch instead of the FEFO batch.',
  },
  {
    code: 'inv.settings.configure',
    name: 'Configure Inventory Settings',
    owner_module: 'INV',
    description: 'View and change inventory settings.',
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
      throw new Error('INV batch permissions were not all found');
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
