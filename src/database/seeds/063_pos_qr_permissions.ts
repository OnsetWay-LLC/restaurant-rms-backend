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
 * POS QR / waiter call / ready notification (2026-11-01). Runs after 058.
 *  - pos.qr.manage: tokens, printable sheet, settings, section waiters
 *  - pos.qr.serve: see and answer requests and drafts, live stream
 *  - pos.qr.report: QR service reports
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'pos.qr.manage',
    'Manage Table QR',
    'Generate, regenerate and unbind table QR codes, print the QR sheet, change QR settings and section waiters.',
  ],
  [
    'pos.qr.serve',
    'Serve QR Requests',
    'See waiter calls and QR order drafts, acknowledge, resolve, confirm drafts into orders and follow the live stream.',
  ],
  [
    'pos.qr.report',
    'View QR Reports',
    'View response-time, volume, abandonment and peak-hour reports of the QR service.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: ALL,
  SHIFT_SUPERVISOR: ['pos.qr.serve', 'pos.qr.report'],
  CASHIER: ['pos.qr.serve'],
  WAITER: ['pos.qr.serve'],
  ACCOUNTANT: ['pos.qr.report'],
  HQ_ACCOUNTANT: ['pos.qr.report'],
  CFO: ['pos.qr.report'],
  AUDITOR: ['pos.qr.report'],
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
          `POS QR permissions for ${roleCode} were not all found`,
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
