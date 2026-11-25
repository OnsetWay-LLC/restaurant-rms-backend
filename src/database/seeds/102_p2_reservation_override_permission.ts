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
 * P2 (2026-11-11): reservation override. Reserved seed 102. Idempotent; a role
 * that does not exist is skipped.
 *  - inv.reservation.override : issue stock that is reserved for other documents
 *                               (inventory voucher posting otherwise stops at the
 *                               available quantity, INSUFFICIENT_AVAILABLE_STOCK)
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'inv.reservation.override',
    'Override Stock Reservations',
    'Issue stock that is reserved for other documents (reservations are ignored for this user).',
    'INV',
  ],
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ['inv.reservation.override'],
  GENERAL_MANAGER: ['inv.reservation.override'],
  INVENTORY_MANAGER: ['inv.reservation.override'],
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
        continue;
      }

      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', permissionCodes);

      if (rows.length !== permissionCodes.length) {
        throw new Error(`P2 permissions for ${roleCode} were not all found`);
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
