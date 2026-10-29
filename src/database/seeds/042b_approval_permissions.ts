import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

/*
 * APR — configurable approvals (2026-10-26). Created before
 * 043_system_roles so the system roles can be granted them there
 * (OWNER gets every permission).
 * - apr.policy.configure: who approves vouchers / transfers / counts,
 *   how many levels (owner).
 * - apr.policy.view: read the approval setup.
 * Signing itself needs no permission: the policy names the approvers.
 */
const PERMISSIONS = [
  [
    'apr.policy.configure',
    'Configure Approvals',
    'Set whether vouchers, transfers and stock counts need approval, the levels and the approvers.',
  ],
  [
    'apr.policy.view',
    'View Approval Setup',
    'View the approval policies and their approvers.',
  ],
].map(([code, name, description]) => ({ code, name, description }));

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const permission of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({ ...permission, owner_module: 'APR', is_active: true })
        .onConflict('code')
        .merge({
          name: permission.name,
          owner_module: 'APR',
          description: permission.description,
          is_active: true,
        });
    }
  });
}
