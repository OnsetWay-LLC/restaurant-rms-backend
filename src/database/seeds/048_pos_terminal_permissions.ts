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
 * POS-0 (2026-10-29) — POS terminals and PIN management. Runs after 047.
 * Signing in with a PIN needs the existing app.pos.access permission.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'pos.terminal.view',
    'View POS Terminals',
    'List the registered POS terminals of a branch.',
  ],
  [
    'pos.terminal.manage',
    'Manage POS Terminals',
    'Register, rotate the token of, and revoke POS terminals.',
  ],
  [
    'pos.pin.manage',
    'Manage Staff PINs',
    'Set or clear the PIN of a staff member.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: ALL,
  SHIFT_SUPERVISOR: ['pos.terminal.view', 'pos.pin.manage'],
  AUDITOR: ['pos.terminal.view'],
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
        throw new Error(`POS permissions for ${roleCode} were not all found`);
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
