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
 * POS-1a (2026-10-29) — orders and tables. Runs after 050.
 * pos.order.view = own orders (B13); pos.order.view_all = every order of the branch.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'pos.order.create',
    'Create POS Orders',
    'Open a new order on a POS terminal.',
  ],
  [
    'pos.order.view',
    'View Own POS Orders',
    'View the orders you are responsible for.',
  ],
  [
    'pos.order.view_all',
    'View All POS Orders',
    'View every order of the branch.',
  ],
  [
    'pos.order.update',
    'Edit POS Orders',
    'Add, change and remove lines on open orders.',
  ],
  ['pos.table.view', 'View Tables', 'View sections and tables.'],
  ['pos.table.manage', 'Manage Tables', 'Create and edit sections and tables.'],
];

const ALL = PERMISSIONS.map(([code]) => code);
const FRONT = [
  'pos.order.create',
  'pos.order.view',
  'pos.order.update',
  'pos.table.view',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: ALL,
  SHIFT_SUPERVISOR: ALL,
  CASHIER: FRONT,
  WAITER: FRONT,
  AUDITOR: ['pos.order.view', 'pos.order.view_all', 'pos.table.view'],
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
          `POS order permissions for ${roleCode} were not all found`,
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
