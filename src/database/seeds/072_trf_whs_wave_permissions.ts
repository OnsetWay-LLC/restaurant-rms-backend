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
 * W4_TRF_WHS (2026-11-04) — approval settings and escalation, transfer
 * pricing, Due-To / Due-From, recurring transfers, reorder suggestions,
 * stock reservations, warehouse rules and access grants. Runs after 068.
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'trf.settings.view',
    'View Transfer Settings',
    'View the transfer approval and escalation settings.',
    'TRF',
  ],
  [
    'trf.settings.configure',
    'Configure Transfer Settings',
    'Change the parent-branch approval rule and the escalation times; run the escalation now.',
    'TRF',
  ],
  [
    'trf.pending_variance.view',
    'View Pending Variances',
    'View stuck variances and approvals with their escalation level.',
    'TRF',
  ],
  [
    'trf.escalation.receive',
    'Receive Transfer Escalations',
    'Receives the second-level escalation of stuck transfers (general manager).',
    'TRF',
  ],
  [
    'trf.pricing_policy.view',
    'View Transfer Pricing Policy',
    'View the transfer pricing policy.',
    'TRF',
  ],
  [
    'trf.pricing_policy.configure',
    'Configure Transfer Pricing Policy',
    'Set actual cost or a transfer price markup, restaurant-wide or per pair of branches.',
    'TRF',
  ],
  [
    'trf.intercompany.view',
    'View Due-To / Due-From',
    'View what a branch owes another branch for transfers.',
    'TRF',
  ],
  [
    'trf.intercompany.settle',
    'Settle Due-To / Due-From',
    'Mark a Due-To / Due-From entry as settled.',
    'TRF',
  ],
  [
    'trf.recurring.view',
    'View Recurring Transfers',
    'View recurring transfer schedules.',
    'TRF',
  ],
  [
    'trf.recurring.manage',
    'Manage Recurring Transfers',
    'Create, change, delete and run recurring transfer schedules.',
    'TRF',
  ],
  [
    'trf.suggestion.view',
    'View Transfer Suggestions',
    'View transfer suggestions made from reorder alerts.',
    'TRF',
  ],
  [
    'trf.suggestion.manage',
    'Manage Transfer Suggestions',
    'Generate, convert and dismiss transfer suggestions.',
    'TRF',
  ],
  [
    'inv.reservation.view',
    'View Stock Reservations',
    'View stock reservations and the available-to-promise quantity.',
    'INV',
  ],
  [
    'inv.reservation.create',
    'Reserve Stock',
    'Reserve stock for a production order or another document.',
    'INV',
  ],
  [
    'inv.reservation.manage',
    'Release or Consume Reservations',
    'Release or consume a stock reservation.',
    'INV',
  ],
  [
    'inv.warehouse.rules.manage',
    'Manage Warehouse Rules',
    'Allowed items, temperature limits, capacity and negative stock of a warehouse.',
    'WHS',
  ],
  [
    'inv.warehouse.access.view',
    'View Warehouse Access Grants',
    'View who may operate a restricted warehouse.',
    'WHS',
  ],
  [
    'inv.warehouse.access.manage',
    'Manage Warehouse Access Grants',
    'Grant or remove access to operate a warehouse.',
    'WHS',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const VIEW_ALL = [
  'trf.settings.view',
  'trf.pending_variance.view',
  'trf.pricing_policy.view',
  'trf.intercompany.view',
  'trf.recurring.view',
  'trf.suggestion.view',
  'inv.reservation.view',
  'inv.warehouse.access.view',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: [
    'trf.pending_variance.view',
    'trf.suggestion.view',
    'trf.suggestion.manage',
    'trf.recurring.view',
    'inv.reservation.view',
    'inv.reservation.create',
    'inv.reservation.manage',
    'inv.warehouse.rules.manage',
    'inv.warehouse.access.view',
    'inv.warehouse.access.manage',
  ],
  INVENTORY_MANAGER: [
    'trf.settings.view',
    'trf.pending_variance.view',
    'trf.recurring.view',
    'trf.recurring.manage',
    'trf.suggestion.view',
    'trf.suggestion.manage',
    'inv.reservation.view',
    'inv.reservation.create',
    'inv.reservation.manage',
    'inv.warehouse.rules.manage',
    'inv.warehouse.access.view',
    'inv.warehouse.access.manage',
  ],
  STOREKEEPER: [
    'trf.pending_variance.view',
    'trf.suggestion.view',
    'inv.reservation.view',
    'inv.reservation.create',
  ],
  KITCHEN_MANAGER: ['inv.reservation.view', 'inv.reservation.create'],
  CFO: [...VIEW_ALL, 'trf.pricing_policy.configure', 'trf.intercompany.settle'],
  HQ_ACCOUNTANT: [
    ...VIEW_ALL,
    'trf.pricing_policy.configure',
    'trf.intercompany.settle',
  ],
  ACCOUNTANT: ['trf.intercompany.view', 'trf.pricing_policy.view'],
  AUDITOR: VIEW_ALL,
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
          `W4 TRF/WHS permissions for ${roleCode} were not all found`,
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
