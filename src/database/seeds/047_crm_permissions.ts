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
 * CRM-1 (2026-10-29) — customers, allergies, VIP tiers and visits.
 * Runs after 046.
 */
const PERMISSIONS: [string, string, string][] = [
  ['crm.customer.view', 'View Customers', 'Search and open customer files.'],
  [
    'crm.customer.create',
    'Create Customers',
    'Create a customer file (with the data-processing consent).',
  ],
  [
    'crm.customer.update',
    'Update Customers',
    'Edit a customer file and blacklist a customer.',
  ],
  [
    'crm.preference.view',
    'View Customer Preferences',
    'View dietary preferences and allergies.',
  ],
  [
    'crm.preference.manage',
    'Manage Customer Preferences',
    'Add or remove preferences and allergies.',
  ],
  [
    'crm.vip.view',
    'View VIP',
    'View VIP tiers, discount policies and customer VIP status.',
  ],
  [
    'crm.vip.configure',
    'Configure VIP',
    'Create VIP tiers and their discount policies.',
  ],
  [
    'crm.vip.override',
    'Override VIP Tier',
    'Promote or demote a customer manually, with a reason.',
  ],
  [
    'crm.visit.view',
    'View Customer Visits',
    'View the visit history of a customer.',
  ],
  [
    'crm.visit.create',
    'Create Manual Visits',
    'Record a visit that has no order.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const FRONT_LINE = [
  'crm.customer.view',
  'crm.customer.create',
  'crm.preference.view',
  'crm.preference.manage',
  'crm.vip.view',
  'crm.visit.view',
  'crm.visit.create',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: [...FRONT_LINE, 'crm.customer.update'],
  SHIFT_SUPERVISOR: FRONT_LINE,
  CASHIER: [
    'crm.customer.view',
    'crm.customer.create',
    'crm.preference.view',
    'crm.preference.manage',
    'crm.vip.view',
    'crm.visit.view',
  ],
  WAITER: ['crm.customer.view', 'crm.preference.view'],
  AUDITOR: [
    'crm.customer.view',
    'crm.preference.view',
    'crm.vip.view',
    'crm.visit.view',
  ],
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
          owner_module: 'CRM',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'CRM', is_active: true });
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
        throw new Error(`CRM permissions for ${roleCode} were not all found`);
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
