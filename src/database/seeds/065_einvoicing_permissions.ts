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
 * EIN - electronic invoicing (2026-11-03). Runs after 064.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'ein.settings.view',
    'View E-Invoicing Settings',
    'View the countries, their adapters and the (masked) e-invoicing settings.',
  ],
  [
    'ein.settings.configure',
    'Configure E-Invoicing',
    'Enable a country, change its credentials and settings, and test the connection.',
  ],
  [
    'ein.document.view',
    'View E-Invoice Documents',
    'View e-invoice documents, their attempts and QR codes.',
  ],
  [
    'ein.document.submit',
    'Submit E-Invoice Documents',
    'Create and submit the e-invoice of a sale by hand.',
  ],
  [
    'ein.document.retry',
    'Retry E-Invoice Documents',
    'Retry or resubmit a pending, failed or rejected e-invoice.',
  ],
  [
    'ein.document.cancel',
    'Cancel E-Invoice Documents',
    'Cancel an e-invoice that the authority has not accepted.',
  ],
  [
    'ein.report.view',
    'View E-Invoicing Reports',
    'View the e-invoicing status summary.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ACCOUNTANT_VIEW = [
  'ein.settings.view',
  'ein.document.view',
  'ein.report.view',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  CFO: ALL,
  BRANCH_MANAGER: [
    'ein.document.view',
    'ein.document.submit',
    'ein.document.retry',
    'ein.report.view',
  ],
  ACCOUNTANT: ACCOUNTANT_VIEW,
  HQ_ACCOUNTANT: ACCOUNTANT_VIEW,
  AUDITOR: ACCOUNTANT_VIEW,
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
        throw new Error(`EIN permissions for ${roleCode} were not all found`);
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
