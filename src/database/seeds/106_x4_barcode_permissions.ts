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
 * X4 (2026-11-11): purchasing barcodes. Reserved seed 106. Idempotent; a role
 * that does not exist is skipped.
 *  - pur.barcode.scan   : GET /purchasing/lookup and read the barcodes of an item / supplier item
 *  - pur.barcode.manage : add / remove purchasing barcodes (import of the entity too)
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'pur.barcode.scan',
    'Scan Purchasing Barcode',
    'Scan a purchasing barcode: item, pack, suppliers, prices, stock and open orders.',
    'PUR',
  ],
  [
    'pur.barcode.manage',
    'Manage Purchasing Barcodes',
    'Add or remove barcodes of inventory purchase units and supplier items.',
    'PUR',
  ],
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ['pur.barcode.scan', 'pur.barcode.manage'],
  GENERAL_MANAGER: ['pur.barcode.scan', 'pur.barcode.manage'],
  PURCHASING_OFFICER: ['pur.barcode.scan', 'pur.barcode.manage'],
  BRANCH_MANAGER: ['pur.barcode.scan'],
  STOREKEEPER: ['pur.barcode.scan'],
  ACCOUNTANT: ['pur.barcode.scan'],
  CFO: ['pur.barcode.scan'],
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

      if (!role) {
        continue;
      }

      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', permissionCodes);

      if (rows.length !== permissionCodes.length) {
        throw new Error(`X4 permissions for ${roleCode} were not all found`);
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
