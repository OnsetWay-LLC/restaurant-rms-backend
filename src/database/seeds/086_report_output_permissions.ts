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
 * N3_EXPORTS (2026-11-09): Excel / CSV / PDF / Word output of every report,
 * data-driven report definitions and the import / export coverage matrix.
 * Reserved seed 086. Idempotent. A role that does not exist in the database
 * is skipped (not an error). Printing and exporting keep using
 * report.print, dio.entity.view and dio.import.run (seed 083).
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'report.custom.manage',
    'Manage Custom Report Definitions',
    'Create, edit and switch off report definitions (export or rpt_v_* view based) that join the report catalog.',
    'RPT',
  ],
  [
    'report.output.configure',
    'Configure Report Output Formats',
    'Choose which output formats (PDF, Excel, Word, CSV, print) the report screens offer.',
    'RPT',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  CFO: ['report.custom.manage'],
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
          `N3_EXPORTS permissions for ${roleCode} were not all found`,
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
