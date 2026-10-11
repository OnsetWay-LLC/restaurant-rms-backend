import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * RCP part B-0 — new system roles and the kitchen settings permissions.
 * Decision (2026-10-11): KITCHEN_MANAGER and CHEF are two separate
 * roles (KITCHEN stays for kitchen staff).
 * Settings: the kitchen manager, chef, owner and branch manager edit
 * everything; the accountant edits only the cost fields.
 */
const ROLES = [
  {
    code: 'KITCHEN_MANAGER',
    name: 'Kitchen Manager',
    description: 'Runs the kitchen: recipes, kitchen settings and approvals.',
  },
  {
    code: 'CHEF',
    name: 'Chef',
    description: 'Writes and maintains recipes.',
  },
];

const PERMISSIONS = [
  [
    'rcp.settings.view',
    'View Kitchen Settings',
    'View the kitchen / recipe settings.',
  ],
  [
    'rcp.settings.configure',
    'Configure Kitchen Settings',
    'Edit kitchen settings: recipe approver roles and the yield warning.',
  ],
  [
    'rcp.settings.configure_cost',
    'Configure Recipe Cost Settings',
    'Edit the cost settings: food cost thresholds and the substitute approval %.',
  ],
].map(([code, name, description]) => ({ code, name, description }));

const KITCHEN_SETTINGS = [
  'rcp.settings.view',
  'rcp.settings.configure',
  'rcp.settings.configure_cost',
];

const GRANTS: Record<string, string[]> = {
  OWNER: KITCHEN_SETTINGS,
  KITCHEN_MANAGER: [...KITCHEN_SETTINGS, 'mnu.item.view', 'mnu.item.suspend'],
  CHEF: [...KITCHEN_SETTINGS, 'mnu.item.view', 'mnu.item.suspend'],
  BRANCH_MANAGER: KITCHEN_SETTINGS,
  ACCOUNTANT: ['rcp.settings.view', 'rcp.settings.configure_cost'],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const role of ROLES) {
      await trx('sec_roles')
        .withSchema(APP_SCHEMA)
        .insert({
          ...role,
          requires_mfa: false,
          is_system_role: true,
          is_active: true,
        })
        .onConflict('code')
        .merge({
          name: role.name,
          description: role.description,
          is_system_role: true,
          is_active: true,
        });
    }

    for (const permission of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({ ...permission, owner_module: 'RCP', is_active: true })
        .onConflict('code')
        .merge({
          name: permission.name,
          owner_module: 'RCP',
          description: permission.description,
          is_active: true,
        });
    }

    const codes = [...new Set(Object.values(GRANTS).flat())];
    const permissionRows = await trx<IdCodeRow>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn('code', codes);
    const permissionByCode = new Map(
      permissionRows.map((row) => [row.code, row.id]),
    );

    const roles = await trx<IdCodeRow>('sec_roles')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn('code', Object.keys(GRANTS));

    for (const role of roles) {
      const rows = (GRANTS[role.code] ?? [])
        .filter((code) => permissionByCode.has(code))
        .map((code) => ({
          role_id: role.id,
          permission_id: permissionByCode.get(code) as string,
          effect: 'allow',
        }));

      if (rows.length === 0) continue;

      await trx('sec_role_permissions')
        .withSchema(APP_SCHEMA)
        .insert(rows)
        .onConflict(['role_id', 'permission_id'])
        .merge({ effect: 'allow' });
    }
  });
}
