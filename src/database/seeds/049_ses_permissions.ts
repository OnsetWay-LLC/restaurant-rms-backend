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
 * SES-1 (2026-10-29) — work periods, cash sessions, cash movements, counts,
 * variances and X / Z reports. Runs after 048.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'ses.shift.create',
    'Open Work Period',
    'Open a work period (shift) on a POS terminal.',
  ],
  [
    'ses.shift.update',
    'Close Work Period',
    'Close a work period and generate its Z report.',
  ],
  [
    'ses.shift.view',
    'View Work Periods',
    'View work periods and their cash sessions.',
  ],
  [
    'ses.session.create',
    'Open Cash Session',
    'Open a cash drawer session with an opening float.',
  ],
  [
    'ses.session.view',
    'View Cash Sessions',
    'View cash sessions, movements and variances.',
  ],
  [
    'ses.cash-movement.create',
    'Record Cash Movement',
    'Record cash in / cash out in an open cash session.',
  ],
  [
    'ses.cash-movement.approve',
    'Approve Cash Movement',
    'Approve or reject a pending cash-out.',
  ],
  [
    'ses.count.create',
    'Record Blind Count',
    'Count the drawer when closing a cash session.',
  ],
  [
    'ses.variance.approve',
    'Approve Cash Variance',
    'Approve a flagged cash variance with a note.',
  ],
  [
    'ses.report.view',
    'View X / Z Reports',
    'View X and Z reports of a work period.',
  ],
  [
    'ses.policy.manage',
    'Manage Cash Policy',
    'Set the branch variance and payout thresholds.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: ALL,
  SHIFT_SUPERVISOR: ALL.filter((c) => c !== 'ses.policy.manage'),
  CASHIER: [
    'ses.shift.create',
    'ses.shift.view',
    'ses.session.create',
    'ses.session.view',
    'ses.cash-movement.create',
    'ses.count.create',
  ],
  AUDITOR: ['ses.shift.view', 'ses.session.view', 'ses.report.view'],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const [code, name, description] of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({
          code,
          name,
          description,
          owner_module: 'SES',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'SES', is_active: true });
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

      const codes = [...new Set(permissionCodes)];
      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', codes);

      if (rows.length !== codes.length) {
        throw new Error(`SES permissions for ${roleCode} were not all found`);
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
