import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * ATT core permissions (FR-ATT-001..009).
 */
const PERMISSIONS = [
  [
    'att.settings.configure',
    'Configure Attendance Settings',
    'Branch network IPs, GPS area, grace, hours and overtime policy.',
  ],
  [
    'att.shift_template.configure',
    'Configure Shift Templates',
    'Create and update shift templates.',
  ],
  ['att.shift.view', 'View Shifts', 'View shift templates and the schedule.'],
  ['att.shift.assign', 'Assign Shifts', 'Assign and remove employee shifts.'],
  [
    'att.check_in.create',
    'Punch Attendance',
    'Check in / out and breaks for yourself.',
  ],
  ['att.check_in.view', 'View Punches', 'View the punches of employees.'],
  [
    'att.correction.create',
    'Request Attendance Correction',
    'Request a correction of your own attendance.',
  ],
  [
    'att.correction.approve',
    'Approve Attendance Corrections',
    'Approve or reject attendance corrections.',
  ],
  [
    'att.correction.override_window',
    'Correction Window Override',
    'Request corrections older than 7 days.',
  ],
  [
    'att.summary.view',
    'View Attendance Summaries',
    'View daily attendance summaries.',
  ],
  [
    'att.summary.recompute',
    'Recompute Attendance',
    'Rebuild daily summaries for a date range.',
  ],
  [
    'att.overtime.approve',
    'Approve Overtime',
    'View, approve and reject overtime.',
  ],
].map(([code, name, description]) => ({ code, name, description }));

const ALL = PERMISSIONS.map((permission) => permission.code);
const SELF = ['att.check_in.create', 'att.correction.create'];

const GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  HR_MANAGER: ALL,
  BRANCH_MANAGER: [
    ...SELF,
    'att.shift_template.configure',
    'att.shift.view',
    'att.shift.assign',
    'att.check_in.view',
    'att.correction.approve',
    'att.summary.view',
    'att.summary.recompute',
    'att.overtime.approve',
  ],
  CASHIER: SELF,
  WAITER: SELF,
  KITCHEN: SELF,
  STOREKEEPER: SELF,
  DRIVER: SELF,
  ACCOUNTANT: SELF,
  AUDITOR: ['att.shift.view', 'att.check_in.view', 'att.summary.view'],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const permission of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({ ...permission, owner_module: 'ATT', is_active: true })
        .onConflict('code')
        .merge({
          name: permission.name,
          owner_module: 'ATT',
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
