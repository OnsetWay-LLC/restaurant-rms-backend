import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * Phase 5 — payroll. Final approval (posting the salaries) is given to
 * the owner and the accountant; HR prepares and calculates.
 */
const PERMISSIONS = [
  ['hr.payroll.view', 'View Payroll', 'View payroll runs and lines.'],
  [
    'hr.payroll.create',
    'Prepare Payroll',
    'Create, submit and cancel payroll runs.',
  ],
  ['hr.payroll.calculate', 'Calculate Payroll', 'Calculate payroll runs.'],
  [
    'hr.payroll.approve',
    'Approve Payroll',
    'Approve (post) or return payroll runs.',
  ],
  [
    'hr.payroll_settings.configure',
    'Payroll Settings',
    'Day divisor and hours per day.',
  ],
  [
    'hr.statutory_config.configure',
    'Social Security Rates',
    'Add social security rates (effective dated).',
  ],
  [
    'hr.bank_transfer.create',
    'Bank Transfer File',
    'Download the salary bank transfer file.',
  ],
].map(([code, name, description]) => ({ code, name, description }));

const ALL = PERMISSIONS.map((permission) => permission.code);

const GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  HR_MANAGER: ALL.filter((code) => code !== 'hr.payroll.approve'),
  ACCOUNTANT: [
    'hr.payroll.view',
    'hr.payroll.approve',
    'hr.bank_transfer.create',
  ],
  AUDITOR: ['hr.payroll.view'],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const permission of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({ ...permission, owner_module: 'HRM', is_active: true })
        .onConflict('code')
        .merge({
          name: permission.name,
          owner_module: 'HRM',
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
