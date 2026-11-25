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
 * Platform wave W5 (AUD / SEC / RPT / DSH / DIO). Reserved seed 073.
 * sec.audit.view, sec.field_permission.configure and sec.sod_rule.configure
 * already exist (001); this adds the rest. Idempotent.
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'sec.audit.configure',
    'Configure Audit Retention',
    'Change the audit log retention period and redaction keys.',
    'SEC',
  ],
  [
    'dashboard.view',
    'View Dashboard',
    'View sales, orders, top items, payments mix and the branch comparison.',
    'DSH',
  ],
  [
    'dashboard.operations.view',
    'View Dashboard Operations',
    'View cash variance, low stock and pending approvals on the dashboard.',
    'DSH',
  ],
  [
    'report.certified.issue',
    'Issue Certified Reports',
    'Export a financial report with the system certification stamp and QR.',
    'RPT',
  ],
  [
    'report.issued.view',
    'View Issued Reports Registry',
    'View the template and the registry of certified reports.',
    'RPT',
  ],
  [
    'report.template.manage',
    'Manage Report Template',
    'Edit the report header, footer and certification phrase.',
    'RPT',
  ],
  [
    'report.issued.revoke',
    'Revoke Issued Report',
    'Mark an issued certified report as revoked.',
    'RPT',
  ],
  [
    'system.restore.approve',
    'Approve Backup Restore',
    'Approve or reject a restore request made by another person.',
    'SYS',
  ],
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: [
    'sec.audit.configure',
    'dashboard.view',
    'dashboard.operations.view',
    'report.certified.issue',
    'report.issued.view',
    'report.template.manage',
    'report.issued.revoke',
    'system.restore.approve',
  ],
  GENERAL_MANAGER: [
    'dashboard.view',
    'dashboard.operations.view',
    'report.certified.issue',
    'report.issued.view',
    'report.template.manage',
    'system.restore.approve',
  ],
  BRANCH_MANAGER: ['dashboard.view', 'dashboard.operations.view'],
  SHIFT_SUPERVISOR: ['dashboard.operations.view'],
  ACCOUNTANT: [
    'dashboard.view',
    'report.certified.issue',
    'report.issued.view',
  ],
  AUDITOR: [
    'dashboard.view',
    'dashboard.operations.view',
    'report.issued.view',
  ],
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
        throw new Error(`${roleCode} role was not found`);
      }

      const codes = [...new Set(permissionCodes)];
      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', codes);

      if (rows.length !== codes.length) {
        throw new Error(
          `Platform wave permissions for ${roleCode} were not all found`,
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
