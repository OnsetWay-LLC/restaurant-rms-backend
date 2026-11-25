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
 * PUR gaps (2026-11-03) — supplier score overrides, return suggestions,
 * agreement expiry alerts, item weights. Runs after 065.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'pur.score.view',
    'View Supplier Scores',
    'View the periodic supplier score snapshots.',
  ],
  [
    'pur.score.recalculate',
    'Recalculate Supplier Scores',
    'Run the supplier score calculation now.',
  ],
  [
    'pur.score.override',
    'Override Supplier Score',
    'Replace a computed supplier score by hand (a reason is required).',
  ],
  [
    'pur.returnsuggestion.view',
    'View Return Suggestions',
    'View the return suggestions made from rejected quantities.',
  ],
  [
    'pur.returnsuggestion.manage',
    'Manage Return Suggestions',
    'Confirm or dismiss a return suggestion.',
  ],
  [
    'pur.supplieritem.alerts',
    'View Agreement Expiry Alerts',
    'View supplier price agreements that are about to expire.',
  ],
  [
    'pur.itemweight.manage',
    'Manage Item Weights',
    'Set the item weights used by the landed cost weight allocation.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const VIEW_ALL = [
  'pur.score.view',
  'pur.returnsuggestion.view',
  'pur.supplieritem.alerts',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: [...VIEW_ALL, 'pur.returnsuggestion.manage'],
  PURCHASING_OFFICER: [
    ...VIEW_ALL,
    'pur.returnsuggestion.manage',
    'pur.score.recalculate',
    'pur.itemweight.manage',
  ],
  INVENTORY_MANAGER: [...VIEW_ALL, 'pur.returnsuggestion.manage'],
  STOREKEEPER: ['pur.returnsuggestion.view'],
  ACCOUNTANT: ['pur.score.view', 'pur.returnsuggestion.view'],
  HQ_ACCOUNTANT: ['pur.score.view', 'pur.returnsuggestion.view'],
  CFO: [...VIEW_ALL, 'pur.itemweight.manage'],
  AUDITOR: VIEW_ALL,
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
          owner_module: 'PUR',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'PUR', is_active: true });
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
          `PUR gap permissions for ${roleCode} were not all found`,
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
