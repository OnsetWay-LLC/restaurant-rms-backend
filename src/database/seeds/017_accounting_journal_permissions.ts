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
 * FR-ACC-007 / 009 / 025 — journal entries and fiscal periods.
 * SRS codes: acc.journal-entry.create / approve / void,
 * acc.period.update / approve. Project codes (no SRS read/settings
 * permission): acc.journal-entry.view, acc.period.view,
 * acc.settings.configure.
 *
 * Team lead decision: manual entries are approved only by the main
 * roles and the accountant → OWNER + ACCOUNTANT.
 */
const PERMISSIONS = [
  {
    code: 'acc.journal-entry.view',
    name: 'View Journal Entries',
    owner_module: 'ACC',
    description: 'View journal entries and their lines.',
  },
  {
    code: 'acc.journal-entry.create',
    name: 'Create Journal Entries',
    owner_module: 'ACC',
    description: 'Create, edit and submit manual journal entries.',
  },
  {
    code: 'acc.journal-entry.approve',
    name: 'Approve Journal Entries',
    owner_module: 'ACC',
    description: 'Approve (post) or reject manual journal entries.',
  },
  {
    code: 'acc.journal-entry.void',
    name: 'Reverse Journal Entries',
    owner_module: 'ACC',
    description: 'Reverse posted journal entries.',
  },
  {
    code: 'acc.period.view',
    name: 'View Fiscal Periods',
    owner_module: 'ACC',
    description: 'View fiscal periods and accounting settings.',
  },
  {
    code: 'acc.period.update',
    name: 'Close Fiscal Periods',
    owner_module: 'ACC',
    description: 'Close a fiscal period.',
  },
  {
    code: 'acc.period.approve',
    name: 'Reopen Fiscal Periods',
    owner_module: 'ACC',
    description: 'Reopen a closed fiscal period within the grace window.',
  },
  {
    code: 'acc.settings.configure',
    name: 'Configure Accounting Settings',
    owner_module: 'ACC',
    description: 'Set the fiscal year start and approval policy.',
  },
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: PERMISSIONS.map((permission) => permission.code),
  ACCOUNTANT: [
    'acc.chart-of-accounts.view',
    'acc.journal-entry.view',
    'acc.journal-entry.create',
    'acc.journal-entry.approve',
    'acc.journal-entry.void',
    'acc.period.view',
    'acc.period.update',
  ],
};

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

    for (const [roleCode, permissionCodes] of Object.entries(ROLE_GRANTS)) {
      const role = await trx<RoleRow>('sec_roles')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .where({ code: roleCode })
        .first();

      if (!role) {
        throw new Error(`${roleCode} role was not found`);
      }

      const permissionRows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', permissionCodes);

      if (permissionRows.length !== permissionCodes.length) {
        throw new Error(`ACC permissions for ${roleCode} were not all found`);
      }

      await trx('sec_role_permissions')
        .withSchema(APP_SCHEMA)
        .insert(
          permissionRows.map((row) => ({
            role_id: role.id,
            permission_id: row.id,
            effect: 'allow',
          })),
        )
        .onConflict(['role_id', 'permission_id'])
        .merge({
          effect: 'allow',
        });
    }
  });
}
