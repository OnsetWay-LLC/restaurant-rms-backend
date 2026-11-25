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

interface BranchRow {
  id: string;
}

/*
 * POS decision gaps (2026-11-02). Runs after 062.
 * pos.order.undo (B9), pos.cheque.approve (E4), pos.risk.view (B14), and the
 * default discount policy rows per branch (B2 / B3) while the table is empty.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'pos.order.undo',
    'Undo Last POS Operation',
    'Undo your own last void, discount or comp within 10 seconds.',
  ],
  [
    'pos.cheque.approve',
    'Approve Risky Cheques',
    'Approve a cheque from a new customer or above the branch threshold.',
  ],
  [
    'pos.risk.view',
    'View Employee Risk Score',
    'View the 0-100 POS risk score of an employee.',
  ],
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ['pos.order.undo', 'pos.cheque.approve', 'pos.risk.view'],
  GENERAL_MANAGER: ['pos.order.undo', 'pos.cheque.approve', 'pos.risk.view'],
  BRANCH_MANAGER: ['pos.order.undo', 'pos.cheque.approve', 'pos.risk.view'],
  SHIFT_SUPERVISOR: ['pos.order.undo', 'pos.cheque.approve'],
  CASHIER: ['pos.order.undo'],
  WAITER: ['pos.order.undo'],
};

/* role, max discount %, daily comp limit; null = unlimited */
const POLICY_DEFAULTS: [string, number | null, number | null][] = [
  ['OWNER', null, null],
  ['SYSTEM_ADMIN', null, null],
  ['GENERAL_MANAGER', null, null],
  ['BRANCH_MANAGER', 25, 20],
  ['SHIFT_SUPERVISOR', 10, 15],
  ['WAITER', 10, 0],
  ['CASHIER', 0, 0],
];

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const [code, name, description] of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({
          code,
          name,
          description,
          owner_module: 'POS',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'POS', is_active: true });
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
          `POS gap permissions for ${roleCode} were not all found`,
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

    /* default discount policy per branch, only while nobody configured any */
    const existing = await trx('pos_discount_policy')
      .withSchema(APP_SCHEMA)
      .select<{ id: string }[]>('id')
      .first();

    if (!existing) {
      const branches = await trx<BranchRow>('branches')
        .withSchema(APP_SCHEMA)
        .select('id');

      for (const branch of branches) {
        await trx('pos_discount_policy')
          .withSchema(APP_SCHEMA)
          .insert(
            POLICY_DEFAULTS.map(([roleCode, percent, comp]) => ({
              branch_id: branch.id,
              role_code: roleCode,
              max_discount_percent: percent,
              comp_daily_limit: comp,
            })),
          );
      }
    }
  });
}
