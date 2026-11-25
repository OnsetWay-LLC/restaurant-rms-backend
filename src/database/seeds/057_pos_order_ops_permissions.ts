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
 * POS-1c (2026-10-29) — order operations. Runs after 056.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'pos.remote-approval.issue',
    'Issue Remote Approval Codes',
    'Issue a time-limited approval code for a cashier who cannot reach the manager.',
  ],
  [
    'pos.payment.reverse',
    'Reverse POS Payments',
    'Reverse a payment on an order that is not yet settled.',
  ],
  ['pos.tips.view', 'View POS Tips', 'View tips per employee.'],
  [
    'pos.drawer.open',
    'Open Drawer (No Sale)',
    'Open the cash drawer without a sale (logged).',
  ],
  [
    'pos.invoice.reprint',
    'Reprint POS Invoices',
    'Reprint an invoice as a stamped copy.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: ALL,
  SHIFT_SUPERVISOR: [
    'pos.payment.reverse',
    'pos.drawer.open',
    'pos.invoice.reprint',
  ],
  CASHIER: ['pos.drawer.open'],
  ACCOUNTANT: ['pos.tips.view'],
  HQ_ACCOUNTANT: ['pos.tips.view'],
  AUDITOR: ['pos.tips.view'],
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
          `POS payment permissions for ${roleCode} were not all found`,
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
