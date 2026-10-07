import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * MNU part A-2 — prices, availability, 86'd, tax groups. The kitchen
 * and the shift supervisor can 86 an item quickly (FR-MNU-009).
 */
const PERMISSIONS = [
  [
    'mnu.price.configure',
    'Configure Menu Prices',
    'Set channel prices and branch price overrides.',
  ],
  [
    'mnu.item.configure_availability',
    'Configure Item Availability',
    'Set the days / hours an item is sold.',
  ],
  [
    'mnu.item.suspend',
    '86 Menu Items',
    'Stop selling an item in a branch for now (86) and bring it back.',
  ],
  [
    'mnu.item.configure_tax',
    'Configure Item Tax Groups',
    'Set the tax group of an item per channel.',
  ],
].map(([code, name, description]) => ({ code, name, description }));

const ALL = PERMISSIONS.map((permission) => permission.code);

const GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  BRANCH_MANAGER: ['mnu.price.configure', 'mnu.item.suspend'],
  SHIFT_SUPERVISOR: ['mnu.item.suspend'],
  KITCHEN: ['mnu.item.suspend'],
  /*
   * Project rule (2026-10-07): anything touching accounting — the
   * owner and the accountant.
   */
  ACCOUNTANT: ['mnu.item.configure_tax'],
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
