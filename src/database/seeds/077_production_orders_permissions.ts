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
 * K2_PRD (2026-11-05) — production orders. Idempotent upsert; runs after 076.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'prd.order.view',
    'View Production Orders',
    'View production orders, pick lists, spoilage, reworks, reasons and tolerances.',
  ],
  [
    'prd.order.create',
    'Manage Production Orders',
    'Create, start, pick, commit and cancel production orders; link transfers.',
  ],
  [
    'prd.order.close',
    'Close Production Orders',
    'Close a production order (variance explanation, tolerance snapshot, journal entry).',
  ],
  [
    'prd.order.reopen',
    'Reopen Production Orders',
    'Reopen a closed production order with a reason (reverses the journal entry).',
  ],
  [
    'prd.spoilage.record',
    'Record Production Spoilage',
    'Record spoiled material against a consumed batch of an order.',
  ],
  [
    'prd.rework.create',
    'Request Rework',
    'Request a rework / item-to-item transform.',
  ],
  [
    'prd.rework.approve',
    'Approve Rework',
    'Approve or reject a rework above the approval threshold.',
  ],
  [
    'prd.config.manage',
    'Configure Production',
    'Manage variance reasons, tolerances and the rework approval threshold.',
  ],
  ['prd.report.view', 'View Production Reports', 'View yield trend reports.'],
];

const ALL = PERMISSIONS.map(([code]) => code);
const OPERATE = [
  'prd.order.view',
  'prd.order.create',
  'prd.spoilage.record',
  'prd.rework.create',
];
const READ = ['prd.order.view', 'prd.report.view'];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  KITCHEN_MANAGER: [
    ...OPERATE,
    'prd.order.close',
    'prd.order.reopen',
    'prd.rework.approve',
    'prd.report.view',
  ],
  BRANCH_MANAGER: [
    ...OPERATE,
    'prd.order.close',
    'prd.rework.approve',
    'prd.report.view',
  ],
  CHEF: OPERATE,
  CFO: [...READ, 'prd.config.manage'],
  ACCOUNTANT: READ,
  HQ_ACCOUNTANT: READ,
  AUDITOR: READ,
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
          owner_module: 'PRD',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'PRD', is_active: true });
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
          `Production permissions for ${roleCode} were not all found`,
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
