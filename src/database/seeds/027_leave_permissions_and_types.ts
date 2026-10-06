import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * Leaves & short leaves (FR-ATT-010..021): permissions + default
 * leave types (editable by HR; the owner can add more).
 */
const PERMISSIONS = [
  [
    'att.leave_type.configure',
    'Configure Leave Types',
    'Create and update leave types and their yearly days.',
  ],
  [
    'att.leave_entitlement.configure',
    'Allocate Leave Balances',
    'Allocate and adjust yearly leave balances.',
  ],
  [
    'att.leave_ledger.view',
    'View Leave Balances',
    'View employee leave balances and the leave ledger.',
  ],
  [
    'att.leave_request.create',
    'Request Leave',
    'Request a leave for yourself.',
  ],
  [
    'att.leave_request.hr_approve',
    'HR Leave Approval',
    'First approval (HR), cancel approved leaves, request on behalf of employees.',
  ],
  [
    'att.leave_request.approve',
    'Manager Leave Approval',
    'Final approval of leaves (branch manager).',
  ],
  [
    'att.leave_request.approve_excess',
    'Approve Leave Above Balance',
    'Approve a leave above the balance as a salary deduction.',
  ],
  [
    'att.short_leave.create',
    'Request Short Leave',
    'Request a short leave (hours) for yourself.',
  ],
  [
    'att.short_leave.retroactive',
    'Retroactive Short Leave',
    'Request a short leave for a past date.',
  ],
  [
    'att.short_leave.hr_approve',
    'HR Short Leave Approval',
    'First approval (HR) of short leaves.',
  ],
  [
    'att.short_leave.approve',
    'Manager Short Leave Approval',
    'Final approval of short leaves (branch manager).',
  ],
  [
    'att.short_leave_conversion.run',
    'Run Short Leave Conversion',
    'Convert accumulated short-leave hours into leave days for a month.',
  ],
].map(([code, name, description]) => ({ code, name, description }));

const ALL = PERMISSIONS.map((permission) => permission.code);
const SELF = ['att.leave_request.create', 'att.short_leave.create'];

const GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  HR_MANAGER: ALL,
  BRANCH_MANAGER: [
    ...SELF,
    'att.leave_ledger.view',
    'att.leave_request.approve',
    'att.leave_request.approve_excess',
    'att.short_leave.approve',
  ],
  CASHIER: SELF,
  WAITER: SELF,
  KITCHEN: SELF,
  STOREKEEPER: SELF,
  DRIVER: SELF,
  ACCOUNTANT: SELF,
  AUDITOR: ['att.leave_ledger.view'],
};

/*
 * Common Jordanian labour-law values; HR edits them.
 */
const LEAVE_TYPES = [
  {
    code: 'ANNUAL',
    name: 'إجازة سنوية',
    is_paid: true,
    annual_days: 14,
    is_conversion_target: true,
    sort_order: 10,
  },
  {
    code: 'SICK',
    name: 'إجازة مرضية',
    is_paid: true,
    annual_days: 14,
    sort_order: 20,
  },
  {
    code: 'EMERGENCY',
    name: 'إجازة طارئة',
    is_paid: true,
    annual_days: 3,
    sort_order: 30,
  },
  {
    code: 'BEREAVEMENT',
    name: 'إجازة وفاة',
    is_paid: true,
    annual_days: 3,
    sort_order: 40,
  },
  {
    code: 'MATERNITY',
    name: 'إجازة أمومة',
    is_paid: true,
    annual_days: 70,
    counts_weekly_off: true,
    allow_excess_as_deduction: false,
    sort_order: 50,
  },
  {
    code: 'HAJJ',
    name: 'إجازة حج',
    is_paid: true,
    annual_days: 14,
    counts_weekly_off: true,
    allow_excess_as_deduction: false,
    sort_order: 60,
  },
  {
    code: 'UNPAID',
    name: 'إجازة بدون راتب',
    is_paid: false,
    annual_days: 0,
    sort_order: 70,
  },
];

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

    /*
     * Insert only: never overwrite what HR changed.
     */
    for (const type of LEAVE_TYPES) {
      await trx('att_leave_types')
        .withSchema(APP_SCHEMA)
        .insert({ ...type, is_system: true })
        .onConflict('code')
        .ignore();
    }
  });
}
