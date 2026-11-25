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
 * N1_PAY (2026-11-09): payment providers (Stripe), connectors framework and
 * weighing scales. Idempotent upsert; runs after 083.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'pay.provider.view',
    'View Payment Providers',
    'See payment provider configuration (secrets are never shown) and fee schedules.',
  ],
  [
    'pay.provider.manage',
    'Manage Payment Providers',
    'Create, change, enable and test payment providers; manage fee schedules.',
  ],
  [
    'pay.intent.view',
    'View Card Payments',
    'List and read online / card payment attempts.',
  ],
  [
    'pay.intent.create',
    'Take Card Payments',
    'Create, confirm and refresh a card payment attempt.',
  ],
  [
    'pay.intent.manage',
    'Capture or Cancel Card Payments',
    'Capture an authorised card payment or cancel an open one.',
  ],
  [
    'pay.refund.create',
    'Refund Card Payments',
    'Send a refund of a card payment to the provider.',
  ],
  [
    'pay.dispute.view',
    'View Payment Disputes',
    'See chargebacks received from the provider.',
  ],
  [
    'pay.dispute.manage',
    'Manage Payment Disputes',
    'Add notes and follow up on chargebacks.',
  ],
  [
    'pay.reconcile.view',
    'View Payment Reconciliation',
    'See provider reconciliation runs and their differences.',
  ],
  [
    'pay.reconcile.manage',
    'Run Payment Reconciliation',
    'Run, import, acknowledge and close provider reconciliations.',
  ],
  [
    'cnx.connector.view',
    'View Connectors',
    'See external API connector definitions (secrets are never shown).',
  ],
  [
    'cnx.connector.manage',
    'Manage Connectors',
    'Create, change, enable and test external API connectors.',
  ],
  [
    'cnx.connector.call',
    'Call Connectors',
    'Run a call through an enabled connector endpoint.',
  ],
  [
    'cnx.log.view',
    'View Connector Request Log',
    'See the request log of connector calls.',
  ],
  [
    'scl.scale.view',
    'View Scales',
    'See registered scales and their last readings.',
  ],
  [
    'scl.scale.manage',
    'Manage Scales',
    'Register scales, rotate bridge tokens, set tare, configure weighed items.',
  ],
  [
    'scl.scale.read',
    'Read Scale Weight',
    'Ask for the current stable weight of a scale (POS by-weight items).',
  ],
  [
    'scl.reading.consume',
    'Use Scale Readings',
    'Mark a reading as used by a sale line or goods receipt.',
  ],
  [
    'scl.reading.manual',
    'Enter Weight Manually',
    'Enter a weight by hand when the scale is not connected (audited).',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: [
    'pay.provider.view',
    'pay.intent.view',
    'pay.intent.create',
    'pay.intent.manage',
    'pay.refund.create',
    'pay.dispute.view',
    'pay.reconcile.view',
    'scl.scale.view',
    'scl.scale.manage',
    'scl.scale.read',
    'scl.reading.consume',
    'scl.reading.manual',
  ],
  SHIFT_SUPERVISOR: [
    'pay.intent.view',
    'pay.intent.create',
    'pay.intent.manage',
    'scl.scale.view',
    'scl.scale.read',
    'scl.reading.consume',
  ],
  CASHIER: [
    'pay.intent.view',
    'pay.intent.create',
    'scl.scale.view',
    'scl.scale.read',
    'scl.reading.consume',
  ],
  WAITER: ['scl.scale.view', 'scl.scale.read'],
  ACCOUNTANT: [
    'pay.provider.view',
    'pay.intent.view',
    'pay.dispute.view',
    'pay.dispute.manage',
    'pay.reconcile.view',
    'pay.reconcile.manage',
  ],
  HQ_ACCOUNTANT: [
    'pay.provider.view',
    'pay.intent.view',
    'pay.dispute.view',
    'pay.dispute.manage',
    'pay.reconcile.view',
    'pay.reconcile.manage',
  ],
  CFO: [
    'pay.provider.view',
    'pay.intent.view',
    'pay.dispute.view',
    'pay.reconcile.view',
    'cnx.connector.view',
    'cnx.log.view',
  ],
  AUDITOR: [
    'pay.provider.view',
    'pay.intent.view',
    'pay.dispute.view',
    'pay.reconcile.view',
    'cnx.connector.view',
    'cnx.log.view',
    'scl.scale.view',
  ],
  STOREKEEPER: [
    'scl.scale.view',
    'scl.scale.read',
    'scl.reading.consume',
    'scl.reading.manual',
  ],
  INVENTORY_MANAGER: [
    'scl.scale.view',
    'scl.scale.manage',
    'scl.scale.read',
    'scl.reading.consume',
    'scl.reading.manual',
  ],
  PURCHASING_OFFICER: [
    'scl.scale.view',
    'scl.scale.read',
    'scl.reading.consume',
  ],
  KITCHEN_MANAGER: ['scl.scale.view', 'scl.scale.read', 'scl.reading.consume'],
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
          owner_module: 'PAY',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'PAY', is_active: true });
    }

    for (const [roleCode, permissionCodes] of Object.entries(ROLE_GRANTS)) {
      const role = await trx<RoleRow>('sec_roles')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .where({ code: roleCode })
        .first();

      /* optional roles may not exist on every installation */
      if (!role) {
        continue;
      }

      const codes = [...new Set(permissionCodes)];
      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', codes);

      if (rows.length !== codes.length) {
        throw new Error(`PAY permissions for ${roleCode} were not all found`);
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
