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
 * FR-ACC-001 / 002 / 003 — chart of accounts and mapping.
 * acc.chart-of-accounts.configure and acc.account-mapping.configure
 * are SRS codes; acc.chart-of-accounts.view is a project code (the SRS
 * defines no read permission). OWNER only by default.
 *
 * The chart itself is NOT seeded: the owner chooses the ready template
 * or an empty chart via POST /accounting/accounts/initialize.
 */
const PERMISSIONS = [
  {
    code: 'acc.chart-of-accounts.view',
    name: 'View Chart of Accounts',
    owner_module: 'ACC',
    description: 'View the chart of accounts.',
  },
  {
    code: 'acc.chart-of-accounts.configure',
    name: 'Configure Chart of Accounts',
    owner_module: 'ACC',
    description: 'Create, rename and deactivate accounts.',
  },
  {
    code: 'acc.account-mapping.configure',
    name: 'Configure Account Mapping',
    owner_module: 'ACC',
    description: 'View and change system account mappings.',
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
      throw new Error('ACC permissions were not all found');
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
