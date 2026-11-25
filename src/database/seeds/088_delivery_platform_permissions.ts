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
 * N5_DLV_PLAT (2026-11-09): delivery aggregator adapters (Talabat, Careem,
 * custom aggregator): configuration, outbound queue, menu availability sync,
 * platform ratings and stock return. Idempotent upsert; runs after 087.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'delivery.platform.view',
    'View Platform Adapters',
    'View adapter configuration, the outbound queue, menu sync state and platform ratings.',
  ],
  [
    'delivery.platform.configure',
    'Configure Platform Adapters',
    'Create and change adapter configuration, enable or disable an adapter, install presets.',
  ],
  [
    'delivery.platform.manage',
    'Operate Platform Adapters',
    'Test the connection, retry or discard queue items, run menu sync, return stock of cancelled platform orders.',
  ],
  [
    'delivery.platform.rating.view',
    'View Platform Ratings',
    'View ratings of orders and items that came from delivery platforms.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  CFO: ALL,
  BRANCH_MANAGER: [
    'delivery.platform.view',
    'delivery.platform.manage',
    'delivery.platform.rating.view',
  ],
  SHIFT_SUPERVISOR: ['delivery.platform.view', 'delivery.platform.rating.view'],
  CASHIER: ['delivery.platform.view'],
  HQ_ACCOUNTANT: ['delivery.platform.view', 'delivery.platform.rating.view'],
  ACCOUNTANT: ['delivery.platform.view'],
  AUDITOR: ['delivery.platform.view', 'delivery.platform.rating.view'],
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
          owner_module: 'DLV',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'DLV', is_active: true });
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
          `Delivery platform permissions for ${roleCode} were not all found`,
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
