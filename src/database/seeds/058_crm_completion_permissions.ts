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
 * CRM completion (2026-11-01) — addresses, notes, occasions, wallet, data
 * requests, segments, settings, merge. Runs after 057.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'crm.address.view',
    'View Customer Addresses',
    "View a customer's addresses.",
  ],
  [
    'crm.address.manage',
    'Manage Customer Addresses',
    'Add, edit and remove customer addresses.',
  ],
  [
    'crm.note.view',
    'View Customer Notes',
    'View internal customer notes visible to all staff.',
  ],
  [
    'crm.note.manage',
    'Manage Customer Notes',
    'Write notes (including managers-only notes) and see managers-only notes.',
  ],
  [
    'crm.occasion.view',
    'View Customer Occasions',
    'View occasions and who is coming up.',
  ],
  [
    'crm.occasion.manage',
    'Manage Customer Occasions',
    'Add or remove customer occasions.',
  ],
  [
    'crm.wallet.view',
    'View Customer Wallet',
    'View a customer wallet balance and ledger.',
  ],
  [
    'crm.wallet.topup',
    'Top Up Customer Wallet',
    'Take money into a customer wallet.',
  ],
  [
    'crm.wallet.adjust',
    'Adjust Customer Wallet',
    'Manually add or remove wallet value (accountant / owner).',
  ],
  [
    'crm.segment.view',
    'View Customer Segments',
    'View segments and their members.',
  ],
  [
    'crm.segment.manage',
    'Manage Customer Segments',
    'Create and edit segments and recalculate customer health.',
  ],
  ['crm.dsar.view', 'View Data Requests', 'View data-subject requests.'],
  [
    'crm.dsar.manage',
    'Manage Data Requests',
    'Record and complete data-subject requests.',
  ],
  [
    'crm.privacy.manage',
    'Manage Data Retention',
    'Review and anonymize customers past the retention period.',
  ],
  ['crm.settings.view', 'View CRM Settings', 'View CRM settings.'],
  [
    'crm.settings.configure',
    'Configure CRM Settings',
    'Change retention, consent text and health thresholds.',
  ],
  [
    'crm.customer.merge',
    'Merge Customers',
    'Merge a duplicate customer file into another.',
  ],
  [
    'crm.customer.change-phone',
    'Change Customer Phone',
    'Change the phone number of an existing customer.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const VIEW_ALL = [
  'crm.address.view',
  'crm.note.view',
  'crm.occasion.view',
  'crm.wallet.view',
  'crm.segment.view',
  'crm.dsar.view',
  'crm.settings.view',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL.filter((c) => c !== 'crm.wallet.adjust'),
  BRANCH_MANAGER: [
    'crm.address.view',
    'crm.address.manage',
    'crm.note.view',
    'crm.note.manage',
    'crm.occasion.view',
    'crm.occasion.manage',
    'crm.wallet.view',
    'crm.wallet.topup',
    'crm.customer.change-phone',
  ],
  SHIFT_SUPERVISOR: [
    'crm.address.view',
    'crm.address.manage',
    'crm.note.view',
    'crm.occasion.view',
    'crm.wallet.view',
    'crm.wallet.topup',
  ],
  CASHIER: [
    'crm.address.view',
    'crm.address.manage',
    'crm.note.view',
    'crm.occasion.view',
    'crm.wallet.view',
    'crm.wallet.topup',
  ],
  WAITER: ['crm.address.view', 'crm.note.view'],
  ACCOUNTANT: [...VIEW_ALL, 'crm.wallet.adjust'],
  HQ_ACCOUNTANT: [...VIEW_ALL, 'crm.wallet.adjust'],
  CFO: [...VIEW_ALL, 'crm.wallet.adjust'],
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
        throw new Error(
          `CRM completion permissions for ${roleCode} were not all found`,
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
