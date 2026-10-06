import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * Phase 4 — absence, lateness policy, penalties / incentives, monthly
 * attendance sheet.
 */
const PERMISSIONS = [
  [
    'att.absence.run',
    'Detect Absences',
    'Create unauthorized absences for days with a shift and no attendance.',
    'ATT',
  ],
  [
    'att.absence.void',
    'Void Absences',
    'Void an absence (excuse) and give the day back.',
    'ATT',
  ],
  [
    'att.lateness_policy.configure',
    'Configure Lateness Policy',
    'Edit the lateness penalty tiers.',
    'ATT',
  ],
  [
    'att.lateness.evaluate',
    'Evaluate Lateness',
    'Create lateness penalties from the monthly count.',
    'ATT',
  ],
  [
    'hr.disciplinary_action.view',
    'View Penalties / Incentives',
    'View penalties and incentives.',
    'HRM',
  ],
  [
    'hr.disciplinary_action.create',
    'Record Penalties / Incentives',
    'Record a penalty or an incentive.',
    'HRM',
  ],
  [
    'hr.disciplinary_action.approve',
    'Approve Penalties / Incentives',
    'Approve or reject penalties and incentives.',
    'HRM',
  ],
  [
    'att.monthly_sheet.view',
    'View Monthly Sheets',
    'View monthly attendance sheets.',
    'ATT',
  ],
  [
    'att.monthly_sheet.generate',
    'Generate Monthly Sheets',
    'Build or refresh the monthly attendance sheets.',
    'ATT',
  ],
  [
    'att.monthly_sheet.approve',
    'Manager Sheet Approval',
    'First approval of monthly sheets (branch manager).',
    'ATT',
  ],
  [
    'att.monthly_sheet.hr_approve',
    'HR Sheet Approval',
    'Final approval of monthly sheets (locks the month).',
    'ATT',
  ],
].map(([code, name, description, owner_module]) => ({
  code,
  name,
  description,
  owner_module,
}));

const ALL = PERMISSIONS.map((permission) => permission.code);

const GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  HR_MANAGER: ALL,
  BRANCH_MANAGER: [
    'att.absence.run',
    'att.lateness.evaluate',
    'hr.disciplinary_action.view',
    'hr.disciplinary_action.create',
    'att.monthly_sheet.view',
    'att.monthly_sheet.generate',
    'att.monthly_sheet.approve',
  ],
  AUDITOR: ['hr.disciplinary_action.view', 'att.monthly_sheet.view'],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const permission of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({ ...permission, is_active: true })
        .onConflict('code')
        .merge({
          name: permission.name,
          owner_module: permission.owner_module,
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
