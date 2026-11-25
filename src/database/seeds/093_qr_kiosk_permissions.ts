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
 * Q1_QR_KIOSK (2026-11-09). Reserved seed 093. Idempotent.
 *  - pos.kiosk.view: see the kiosk orders and kiosk terminals of a branch
 *  - pos.kiosk.manage: report a card result from the terminal bridge, cancel a
 *    kiosk order, set the card reader of a kiosk
 * (the kiosk settings themselves are part of the QR settings: pos.qr.manage;
 * the menu-visits report is part of the QR reports: pos.qr.report).
 * A role missing from the database is skipped.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'pos.kiosk.view',
    'View Kiosk Orders',
    'View the orders placed on the self-order kiosks and the kiosk terminals of a branch.',
  ],
  [
    'pos.kiosk.manage',
    'Manage Kiosk',
    'Report a card terminal result for a kiosk order, cancel a kiosk order and set the card reader of a kiosk.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: ALL,
  SHIFT_SUPERVISOR: ['pos.kiosk.view'],
  CASHIER: ['pos.kiosk.view'],
  ACCOUNTANT: ['pos.kiosk.view'],
  HQ_ACCOUNTANT: ['pos.kiosk.view'],
  CFO: ['pos.kiosk.view'],
  AUDITOR: ['pos.kiosk.view'],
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

      if (!role) continue;

      const codes = [...new Set(permissionCodes)];
      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', codes);

      if (rows.length !== codes.length) {
        throw new Error(
          `Q1_QR_KIOSK permissions for ${roleCode} were not all found`,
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
