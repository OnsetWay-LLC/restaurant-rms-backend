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
 * POS-1c (2026-10-29) — cheques and credit sales. Runs after 054.
 */
const PERMISSIONS: [string, string, string][] = [
  ['pos.cheque.view', 'View POS Cheques', 'View cheques received as payment.'],
  [
    'pos.cheque.manage',
    'Manage POS Cheques',
    'Move cheques through deposit, clearing and bounce.',
  ],
  [
    'pos.credit-limit.manage',
    'Manage Credit Limits',
    'Set the credit limit of customers for sales on account.',
  ],
  [
    'pos.credit.override',
    'Override Credit Limit',
    'Approve a sale on account above the credit limit.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: ALL,
  ACCOUNTANT: [
    'pos.cheque.view',
    'pos.cheque.manage',
    'pos.credit-limit.manage',
  ],
  HQ_ACCOUNTANT: [
    'pos.cheque.view',
    'pos.cheque.manage',
    'pos.credit-limit.manage',
  ],
  AUDITOR: ['pos.cheque.view'],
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
