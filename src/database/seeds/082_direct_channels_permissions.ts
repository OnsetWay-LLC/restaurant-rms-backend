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
 * C1_DRC (2026-11-05). Runs after 075. The public customer API has no
 * permission (it is public); these are the STAFF permissions of the module:
 *  - drc.settings.manage: per-branch online settings (COD cap, POS bridge), SEO, reservation settings
 *  - drc.order.view / drc.order.manage: online orders list, retry the POS push, cancel/reject
 *  - drc.reservation.manage: see and cancel reservations
 * The table service-call catalog and report reuse pos.qr.manage / pos.qr.serve / pos.qr.report.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'drc.settings.manage',
    'Manage Online Ordering Settings',
    'Configure online ordering per branch: channels, COD cap, payment, POS bridge, SEO and reservation settings.',
  ],
  [
    'drc.order.view',
    'View Online Orders',
    'See orders placed by customers on the web or the app.',
  ],
  [
    'drc.order.manage',
    'Manage Online Orders',
    'Retry the hand-over of an online order to the POS, reject or cancel an online order.',
  ],
  [
    'drc.reservation.manage',
    'Manage Reservations',
    'See and cancel table reservations.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: [
    'drc.order.view',
    'drc.order.manage',
    'drc.reservation.manage',
  ],
  SHIFT_SUPERVISOR: [
    'drc.order.view',
    'drc.order.manage',
    'drc.reservation.manage',
  ],
  CASHIER: ['drc.order.view'],
  WAITER: ['drc.reservation.manage'],
  ACCOUNTANT: ['drc.order.view'],
  HQ_ACCOUNTANT: ['drc.order.view'],
  CFO: ['drc.order.view'],
  AUDITOR: ['drc.order.view'],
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
          owner_module: 'DRC',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'DRC', is_active: true });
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
          `Direct channels permissions for ${roleCode} were not all found`,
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
