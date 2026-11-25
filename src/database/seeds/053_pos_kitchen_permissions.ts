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
 * POS-1b (2026-10-29) — kitchen, stations and voids. Runs after 052.
 * void.apply = request a void; without void.approve an approver PIN is needed.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'pos.kitchen.view',
    'View Kitchen Tickets',
    'View the lines sent to a kitchen station.',
  ],
  [
    'pos.kitchen.update',
    'Update Kitchen Tickets',
    'Mark kitchen lines ready or served.',
  ],
  [
    'pos.kitchen.manage',
    'Manage Kitchen Stations',
    'Create stations and route items to them.',
  ],
  [
    'pos.void.apply',
    'Void POS Lines',
    'Void a line that was sent to the kitchen.',
  ],
  ['pos.void.approve', 'Approve POS Voids', 'Approve a void by PIN.'],
  [
    'pos.settings.manage',
    'Manage POS Branch Settings',
    'Choose the warehouse a branch sells from.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);
const MANAGER = [
  'pos.kitchen.view',
  'pos.kitchen.update',
  'pos.kitchen.manage',
  'pos.void.apply',
  'pos.void.approve',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: ALL,
  SHIFT_SUPERVISOR: MANAGER,
  CASHIER: ['pos.kitchen.view', 'pos.kitchen.update', 'pos.void.apply'],
  WAITER: ['pos.kitchen.view', 'pos.kitchen.update', 'pos.void.apply'],
  KITCHEN: ['pos.kitchen.view', 'pos.kitchen.update'],
  CHEF: ['pos.kitchen.view', 'pos.kitchen.update'],
  KITCHEN_MANAGER: [
    'pos.kitchen.view',
    'pos.kitchen.update',
    'pos.kitchen.manage',
  ],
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
          `POS kitchen permissions for ${roleCode} were not all found`,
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
