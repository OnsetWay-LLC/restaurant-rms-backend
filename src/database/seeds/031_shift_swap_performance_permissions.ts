import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * Phase 6 — shift swaps (FR-HRM-007) and performance reviews.
 */
const PERMISSIONS = [
  [
    'hr.shift_swap.create',
    'Request Shift Swap',
    'Ask a colleague to take or exchange your shift.',
  ],
  [
    'hr.shift_swap.approve',
    'Approve Shift Swaps',
    'Approve or reject shift swaps (branch manager).',
  ],
  [
    'hr.performance.configure',
    'Configure Review Criteria',
    'Define the performance review criteria and weights.',
  ],
  [
    'hr.performance.review',
    'Write Performance Reviews',
    'Create and submit performance reviews.',
  ],
  [
    'hr.performance.view',
    'View Performance Reviews',
    'View all performance reviews.',
  ],
].map(([code, name, description]) => ({ code, name, description }));

const ALL = PERMISSIONS.map((permission) => permission.code);
const SELF = ['hr.shift_swap.create'];

const GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  HR_MANAGER: ALL,
  BRANCH_MANAGER: [
    'hr.shift_swap.create',
    'hr.shift_swap.approve',
    'hr.performance.review',
    'hr.performance.view',
  ],
  SHIFT_SUPERVISOR: SELF,
  ACCOUNTANT: SELF,
  CASHIER: SELF,
  WAITER: SELF,
  KITCHEN: SELF,
  STOREKEEPER: SELF,
  DRIVER: SELF,
  AUDITOR: ['hr.performance.view'],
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
