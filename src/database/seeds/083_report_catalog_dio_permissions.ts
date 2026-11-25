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
 * R1_RPT_DIO (2026-11-05): letterhead / PDF reports, report catalog and
 * data-io. Reserved seed 083. Idempotent. A role that does not exist in the
 * database is skipped (not an error), so the seed runs on any install.
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'report.print',
    'Print Reports',
    'Print any report as PDF / print-ready HTML with the company letterhead.',
    'RPT',
  ],
  [
    'report.branding.manage',
    'Manage Report Letterhead',
    'Edit the company / branch letterhead (name, address, phone, logo, footer) used on printed reports.',
    'RPT',
  ],
  [
    'sec.role_matrix.export',
    'Export Role Permission Matrix',
    'Export the matrix of roles and permissions (Excel, CSV or print).',
    'SEC',
  ],
  [
    'dio.entity.view',
    'View Data Entities',
    'See the list of entities that can be imported and exported, and their templates.',
    'DIO',
  ],
  [
    'dio.entity.configure',
    'Configure Data Entities',
    'Switch a data entity on or off for import / export.',
    'DIO',
  ],
  [
    'dio.import.run',
    'Run Data Import',
    'Validate and commit an import file (the target entity permission is also required).',
    'DIO',
  ],
  [
    'dio.export.create',
    'Create Export Jobs',
    'Create asynchronous export jobs for entities the user may view.',
    'DIO',
  ],
  [
    'dio.export.full.request',
    'Request Full Export',
    'Request an export of several sensitive entities (needs a reason and a second approver).',
    'DIO',
  ],
  [
    'dio.export.full.approve',
    'Approve Full Export',
    'Approve or reject a full export requested by another person.',
    'DIO',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL.filter((code) => code !== 'dio.export.full.approve'),
  BRANCH_MANAGER: ['report.print', 'dio.entity.view', 'dio.export.create'],
  ACCOUNTANT: ['report.print', 'dio.entity.view', 'dio.export.create'],
  HQ_ACCOUNTANT: ['report.print', 'dio.entity.view', 'dio.export.create'],
  CFO: [
    'report.print',
    'dio.entity.view',
    'dio.export.create',
    'sec.role_matrix.export',
  ],
  HR_MANAGER: ['report.print', 'dio.entity.view', 'dio.export.create'],
  AUDITOR: ['report.print', 'dio.entity.view', 'sec.role_matrix.export'],
  SHIFT_SUPERVISOR: ['report.print'],
  CASHIER: [],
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
      if (permissionCodes.length === 0) {
        continue;
      }

      const role = await trx<RoleRow>('sec_roles')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .where({ code: roleCode })
        .first();

      if (!role) {
        continue;
      }

      const codes = [...new Set(permissionCodes)];
      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', codes);

      if (rows.length !== codes.length) {
        throw new Error(
          `R1_RPT_DIO permissions for ${roleCode} were not all found`,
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
