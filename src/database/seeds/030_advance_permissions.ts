import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * Phase 6 — employee advances (ADV). Branch manager approves first,
 * HR approves and sets the repayment plan, the accountant disburses.
 */
const PERMISSIONS = [
  [
    'hr.advance.view',
    'View Advances',
    'View employee advance requests and schedules.',
  ],
  [
    'hr.advance.create',
    'Request Advance',
    'Request an advance for yourself (or for others with an approval permission).',
  ],
  [
    'hr.advance.manager_approve',
    'Manager Advance Approval',
    'First approval of advances (branch manager).',
  ],
  [
    'hr.advance.hr_approve',
    'HR Advance Approval',
    'Approve advances and set the repayment plan.',
  ],
  [
    'hr.advance.disburse',
    'Disburse Advances',
    'Record the payment of an approved advance.',
  ],
  [
    'hr.advance.repayment.record',
    'Record Advance Repayment',
    'Record a cash repayment of an advance.',
  ],
].map(([code, name, description]) => ({ code, name, description }));

const ALL = PERMISSIONS.map((permission) => permission.code);
const SELF = ['hr.advance.create'];

const GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  HR_MANAGER: ALL.filter((code) => code !== 'hr.advance.disburse'),
  BRANCH_MANAGER: [
    'hr.advance.view',
    'hr.advance.create',
    'hr.advance.manager_approve',
  ],
  ACCOUNTANT: [
    'hr.advance.view',
    'hr.advance.create',
    'hr.advance.disburse',
    'hr.advance.repayment.record',
  ],
  AUDITOR: ['hr.advance.view'],
  CASHIER: SELF,
  WAITER: SELF,
  KITCHEN: SELF,
  STOREKEEPER: SELF,
  DRIVER: SELF,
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
