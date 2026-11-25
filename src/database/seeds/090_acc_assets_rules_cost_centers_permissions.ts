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
 * N7_ACC (2026-11-09): fixed assets, posting rules, cost centers.
 * Reserved seed 090. Idempotent. A role that does not exist in the
 * database is skipped (not an error), so the seed runs on any install.
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'acc.fixed_asset.view',
    'View Fixed Assets',
    'View the fixed asset register, schedules and reports.',
    'ACC',
  ],
  [
    'acc.fixed_asset.create',
    'Create Fixed Assets',
    'Register a fixed asset and generate its depreciation schedule.',
    'ACC',
  ],
  [
    'acc.fixed_asset.update',
    'Update Fixed Assets',
    'Edit an asset, adjust its cost, request its disposal.',
    'ACC',
  ],
  [
    'acc.fixed_asset.approve',
    'Approve Asset Disposal',
    'Finance manager approval of a fixed asset disposal.',
    'ACC',
  ],
  [
    'acc.fixed_asset.depreciate',
    'Run Depreciation',
    'Run monthly depreciation and change the depreciation job settings.',
    'ACC',
  ],
  [
    'acc.fixed_asset.configure',
    'Configure Fixed Asset Categories',
    'Manage fixed asset categories and their accounts.',
    'ACC',
  ],
  [
    'acc.posting-rules.view',
    'View Posting Rules',
    'View configurable posting rules and the event catalog.',
    'ACC',
  ],
  [
    'acc.posting-rules.configure',
    'Configure Posting Rules',
    'Create, edit, activate and disable configurable posting rules.',
    'ACC',
  ],
  [
    'acc.cost_center.view',
    'View Cost Centers',
    'View cost centers and their tree.',
    'ACC',
  ],
  [
    'acc.cost_center.manage',
    'Manage Cost Centers',
    'Create, edit and deactivate cost centers and account defaults.',
    'ACC',
  ],
  [
    'acc.cost_center.tag',
    'Tag Journal Lines',
    'Tag journal lines with a cost center and dimensions.',
    'ACC',
  ],
  [
    'acc.cost_center.report',
    'Cost Center Reports',
    'Run the cost center profit and expense reports.',
    'ACC',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);
const VIEWS = [
  'acc.fixed_asset.view',
  'acc.posting-rules.view',
  'acc.cost_center.view',
  'acc.cost_center.report',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  CFO: ALL,
  ACCOUNTANT: ALL.filter((code) => code !== 'acc.fixed_asset.approve'),
  HQ_ACCOUNTANT: ALL.filter((code) => code !== 'acc.fixed_asset.approve'),
  BRANCH_MANAGER: [...VIEWS],
  AUDITOR: [...VIEWS],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const [code, name, description, ownerModule] of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({
          code,
          name,
          description,
          owner_module: ownerModule,
          is_active: true,
        })
        .onConflict('code')
        .merge({
          name,
          description,
          owner_module: ownerModule,
          is_active: true,
        });
    }

    for (const [roleCode, permissionCodes] of Object.entries(ROLE_GRANTS)) {
      if (permissionCodes.length === 0) {
        continue;
      }

      const role = await trx<RoleRow>('sec_roles')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .where({ code: roleCode })
        .first();

      if (!role) {
        continue;
      }

      const codes = [...new Set(permissionCodes)];
      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', codes);

      if (rows.length !== codes.length) {
        throw new Error(
          `N7_ACC permissions for ${roleCode} were not all found`,
        );
      }

      await trx('sec_role_permissions')
        .withSchema(APP_SCHEMA)
        .insert(
          rows.map((row) => ({
            role_id: role.id,
            permission_id: row.id,
            effect: 'allow',
          })),
        )
        .onConflict(['role_id', 'permission_id'])
        .merge({ effect: 'allow' });
    }
  });
}
