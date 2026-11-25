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
 * Z2_FIN (2026-11-09): hierarchical accounting period close (BR-ORG-13).
 * Reserved seed 096. Idempotent. A role that does not exist is skipped.
 * Reopening a period is a higher permission than closing it: owner, general
 * manager and CFO only. The notification channel settings reuse the
 * existing ntf.settings.configure permission.
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'org.period.view',
    'View Period Closures',
    'See which branch closed which accounting period, the closing tree and the adjustments.',
    'ORG',
  ],
  [
    'org.period.close',
    'Close Accounting Period',
    'Close an accounting period for a branch (children first, head office last).',
    'ORG',
  ],
  [
    'org.period.reopen',
    'Reopen Accounting Period',
    'Reopen a closed period for a branch with a reason and an expected close date.',
    'ORG',
  ],
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ['org.period.view', 'org.period.close', 'org.period.reopen'],
  GENERAL_MANAGER: ['org.period.view', 'org.period.close', 'org.period.reopen'],
  CFO: ['org.period.view', 'org.period.close', 'org.period.reopen'],
  HQ_ACCOUNTANT: ['org.period.view', 'org.period.close'],
  ACCOUNTANT: ['org.period.view'],
  BRANCH_MANAGER: ['org.period.view', 'org.period.close'],
  AUDITOR: ['org.period.view'],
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
          `Z2_FIN permissions for ${roleCode} were not all found`,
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
