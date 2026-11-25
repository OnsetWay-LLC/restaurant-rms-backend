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
 * EIN wave 6 (2026-11-04): rejection catalog management and the e-invoice archive.
 * Idempotent upsert; the other wave-6 changes (PRM / LOY / CRM / SAL / POS) reuse
 * existing permissions. Runs after 068.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'ein.rejection_catalog.manage',
    'Manage E-Invoice Rejection Catalog',
    'Add and edit the classified rejection reasons (text and corrective action per authority code).',
  ],
  [
    'ein.archive.view',
    'View E-Invoice Archive',
    'View the archive of accepted e-invoice documents and the export history.',
  ],
  [
    'ein.archive.export',
    'Export E-Invoice Archive',
    'Export the archive package of a period (every export is audit logged).',
  ],
  [
    'ein.archive.manage',
    'Manage E-Invoice Archive',
    'Archive documents by hand and run the archive job.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  CFO: ALL,
  ACCOUNTANT: ['ein.archive.view', 'ein.archive.export'],
  HQ_ACCOUNTANT: ['ein.archive.view', 'ein.archive.export'],
  AUDITOR: ['ein.archive.view', 'ein.archive.export'],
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
          owner_module: 'EIN',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'EIN', is_active: true });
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
          `EIN wave 6 permissions for ${roleCode} were not all found`,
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
