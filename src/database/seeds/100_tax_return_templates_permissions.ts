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
 * T2_TAX_RETURN (2026-11-10): data-driven, multi-country tax return.
 * Reserved seed 100. Idempotent. A role that does not exist is skipped.
 * Reading a return and the reconciliation keeps using the existing
 * acc.trial-balance.view; preparing / approving keeps acc.period.update /
 * acc.period.approve. New permissions:
 *   template   : tax return templates, regimes, rates (admin of the forms)
 *   customs    : customs declarations register (boxes 3, 4, 5)
 *   adjustment : tax adjustments register (boxes 12, 13)
 *   setup      : return classes of tax groups, special-tax groups and tags
 *   lock       : release the period lock of an approved return
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'acc.tax-template.view',
    'View Tax Return Templates',
    'See the tax regimes, rates and return templates (boxes and formulas) and what each country or branch uses.',
    'ACC',
  ],
  [
    'acc.tax-template.manage',
    'Manage Tax Return Templates',
    'Create, clone, edit, test, activate and assign tax return templates, regimes and rates.',
    'ACC',
  ],
  [
    'acc.tax-customs.view',
    'View Customs Declarations',
    'See the customs declarations register that feeds the import boxes of the tax return.',
    'ACC',
  ],
  [
    'acc.tax-customs.manage',
    'Manage Customs Declarations',
    'Create, post and void customs declarations (imports, imported services, exports).',
    'ACC',
  ],
  [
    'acc.tax-adjustment.manage',
    'Manage Tax Adjustments',
    'Record and void tax adjustments in favour of the registrant or the tax department.',
    'ACC',
  ],
  [
    'acc.tax-setup.manage',
    'Manage Tax Return Setup',
    'Set how tax groups are reported (export, non-taxable ...) and manage special-tax groups, rates and item tags.',
    'ACC',
  ],
  [
    'acc.tax-lock.release',
    'Release Tax Period Lock',
    'Release the lock of a tax period after its return was approved, with a reason.',
    'ACC',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  CFO: ALL,
  HQ_ACCOUNTANT: [
    'acc.tax-template.view',
    'acc.tax-customs.view',
    'acc.tax-customs.manage',
    'acc.tax-adjustment.manage',
    'acc.tax-setup.manage',
  ],
  ACCOUNTANT: [
    'acc.tax-template.view',
    'acc.tax-customs.view',
    'acc.tax-customs.manage',
  ],
  AUDITOR: ['acc.tax-template.view', 'acc.tax-customs.view'],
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
          `T2_TAX_RETURN permissions for ${roleCode} were not all found`,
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
