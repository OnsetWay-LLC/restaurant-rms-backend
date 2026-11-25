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
 * Wave W3_HR_SES (2026-11-04): advance policy / eligibility override /
 * reschedule / defer (ADV), tips distribution (HRM-018), operating periods
 * and e-payment settlements (SES). Runs after 068.
 * [code, name, description, owner module]
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'hr.advance_policy.configure',
    'Configure Advance Policy',
    'Set the advance limits (amount, service months, concurrent advances, installments) per restaurant or branch.',
    'HRM',
  ],
  [
    'hr.advance.override_eligibility',
    'Override Advance Eligibility',
    'Submit an advance request the policy marks not eligible, with a logged reason.',
    'HRM',
  ],
  [
    'hr.advance.repayment_plan.amend',
    'Reschedule Advance Repayment',
    'Replace the remaining repayment plan of a paid advance.',
    'HRM',
  ],
  [
    'hr.advance.installment.defer',
    'Defer Advance Installment',
    'Move an advance installment (and the ones after it) to a later month.',
    'HRM',
  ],
  [
    'hr.tip.view',
    'View Tip Distribution',
    'View tip / service charge distributions and their settings.',
    'HRM',
  ],
  [
    'hr.tip.manage',
    'Manage Tip Distribution',
    'Set the distribution method and create, recalculate or cancel a distribution.',
    'HRM',
  ],
  [
    'hr.tip.approve',
    'Approve Tip Distribution',
    'Approve a distribution so the payroll pays it.',
    'HRM',
  ],
  [
    'ses.period.view',
    'View Operating Periods',
    'View operating periods and the memos of writes refused by a closed period.',
    'SES',
  ],
  [
    'ses.period.update',
    'Manage Operating Periods',
    'Create and close operating periods; resolve locked-period memos.',
    'SES',
  ],
  [
    'ses.period.approve',
    'Reopen Operating Period',
    'Exceptionally reopen a closed operating period with a written reason.',
    'SES',
  ],
  [
    'ses.settlement.view',
    'View Payment Settlements',
    'View e-payment settlement reconciliation batches.',
    'SES',
  ],
  [
    'ses.settlement.update',
    'Manage Payment Settlements',
    'Create settlement batches, enter the settled amount and match payments.',
    'SES',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  HR_MANAGER: [
    'hr.advance_policy.configure',
    'hr.advance.override_eligibility',
    'hr.advance.repayment_plan.amend',
    'hr.advance.installment.defer',
    'hr.tip.view',
    'hr.tip.manage',
    'hr.tip.approve',
  ],
  HR_OFFICER: ['hr.tip.view'],
  PAYROLL_OFFICER: ['hr.tip.view'],
  BRANCH_MANAGER: [
    'hr.advance.override_eligibility',
    'hr.advance.installment.defer',
    'hr.tip.view',
    'hr.tip.manage',
    'ses.period.view',
    'ses.settlement.view',
  ],
  SHIFT_SUPERVISOR: ['ses.period.view'],
  ACCOUNTANT: [
    'hr.tip.view',
    'hr.tip.approve',
    'ses.period.view',
    'ses.period.update',
    'ses.settlement.view',
    'ses.settlement.update',
  ],
  HQ_ACCOUNTANT: [
    'hr.tip.view',
    'hr.tip.approve',
    'ses.period.view',
    'ses.period.update',
    'ses.settlement.view',
    'ses.settlement.update',
  ],
  CFO: [
    'hr.tip.view',
    'hr.tip.approve',
    'ses.period.view',
    'ses.period.update',
    'ses.period.approve',
    'ses.settlement.view',
    'ses.settlement.update',
  ],
  AUDITOR: ['hr.tip.view', 'ses.period.view', 'ses.settlement.view'],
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
        throw new Error(
          `HR/SES wave permissions for ${roleCode} were not all found`,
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
