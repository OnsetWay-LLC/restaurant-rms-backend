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
 * X5 (2026-11-11): the shared receipt / invoice print template. Reserved
 * seed 107. Idempotent; a role that does not exist is skipped.
 * Printing a document needs the view permission of the document itself
 * (pos.invoice.view, sal.invoice.view, pur.order.view ...); only the template
 * settings (paper default, wording, QR / cashier switches) have their own:
 *   rcp.settings.view   : read the template settings
 *   rcp.settings.manage : change them
 * The special tax uses the existing tax-return setup (acc.tax-setup.manage).
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'rcp.settings.view',
    'View Receipt Template Settings',
    'See the settings of the shared 72 mm / A4 receipt template.',
    'RCP',
  ],
  [
    'rcp.settings.manage',
    'Manage Receipt Template Settings',
    'Change the default paper, the thank-you wording and the QR / cashier switches of the receipt template.',
    'RCP',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  CFO: ALL,
  BRANCH_MANAGER: ['rcp.settings.view'],
  HQ_ACCOUNTANT: ['rcp.settings.view'],
  ACCOUNTANT: ['rcp.settings.view'],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const [code, name, description, ownerModule] of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({
          code,
          name,
          description,
          owner_module: ownerModule,
          is_active: true,
        })
        .onConflict('code')
        .merge({
          name,
          description,
          owner_module: ownerModule,
          is_active: true,
        });
    }

    for (const [roleCode, permissionCodes] of Object.entries(ROLE_GRANTS)) {
      const role = await trx<RoleRow>('sec_roles')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .where({ code: roleCode })
        .first();

      if (!role) continue;

      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', permissionCodes);

      if (rows.length !== permissionCodes.length) {
        throw new Error(
          `X5 receipt permissions for ${roleCode} were not all found`,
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
