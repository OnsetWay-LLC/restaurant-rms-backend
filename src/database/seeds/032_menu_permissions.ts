import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * MNU part A-1 — menu categories, items and modifiers. The menu is
 * managed centrally (owner); branch managers switch modifier options
 * off for their branch; staff read the menu.
 */
const PERMISSIONS = [
  ['mnu.item.view', 'View Menu', 'View menu categories, items and modifiers.'],
  ['mnu.category.create', 'Create Menu Categories', 'Create menu categories.'],
  [
    'mnu.category.update',
    'Update Menu Categories',
    'Edit, reorder and deactivate menu categories.',
  ],
  ['mnu.item.create', 'Create Menu Items', 'Create menu items.'],
  [
    'mnu.item.update',
    'Update Menu Items',
    'Edit menu items, images, barcodes and display order.',
  ],
  [
    'mnu.modifier.create',
    'Create Modifier Groups',
    'Create modifier groups and options.',
  ],
  [
    'mnu.modifier.update',
    'Update Modifier Groups',
    'Edit modifier groups and options.',
  ],
  [
    'mnu.item_modifier.configure',
    'Link Modifiers to Items',
    'Link modifier groups to menu items.',
  ],
  [
    'mnu.item_modifier.override_branch',
    'Branch Modifier Override',
    'Switch a modifier option off for one branch.',
  ],
].map(([code, name, description]) => ({ code, name, description }));

const ALL = PERMISSIONS.map((permission) => permission.code);
const VIEW = ['mnu.item.view'];

const GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  BRANCH_MANAGER: ['mnu.item.view', 'mnu.item_modifier.override_branch'],
  SHIFT_SUPERVISOR: VIEW,
  CASHIER: VIEW,
  WAITER: VIEW,
  KITCHEN: VIEW,
  ACCOUNTANT: VIEW,
  AUDITOR: VIEW,
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const permission of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({ ...permission, owner_module: 'MNU', is_active: true })
        .onConflict('code')
        .merge({
          name: permission.name,
          owner_module: 'MNU',
          description: permission.description,
          is_active: true,
        });
    }

    const permissionRows = await trx<IdCodeRow>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn('code', ALL);

    const permissionByCode = new Map(
      permissionRows.map((row) => [row.code, row.id]),
    );

    const roles = await trx<IdCodeRow>('sec_roles')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn('code', Object.keys(GRANTS));

    for (const role of roles) {
      const rows = (GRANTS[role.code] ?? []).map((code) => ({
        role_id: role.id,
        permission_id: permissionByCode.get(code) as string,
        effect: 'allow',
      }));

      await trx('sec_role_permissions')
        .withSchema(APP_SCHEMA)
        .insert(rows)
        .onConflict(['role_id', 'permission_id'])
        .merge({ effect: 'allow' });
    }
  });
}
