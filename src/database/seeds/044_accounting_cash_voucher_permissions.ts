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
 * Checklist item #7 — receipt / payment vouchers and party statements.
 * The accountants (CFO, mother's accountant, branch accountant) and the
 * owner; a branch accountant works on its own branch book only (the
 * book access rules of ACC-ENT).
 */
const PERMISSIONS = [
  {
    code: 'acc.cash-voucher.view',
    name: 'View Receipt / Payment Vouchers',
    owner_module: 'ACC',
    description:
      'View receipt and payment vouchers, party statements and aging.',
  },
  {
    code: 'acc.cash-voucher.create',
    name: 'Create Receipt / Payment Vouchers',
    owner_module: 'ACC',
    description: 'Create receipt and payment vouchers.',
  },
  {
    code: 'acc.cash-voucher.void',
    name: 'Void Receipt / Payment Vouchers',
    owner_module: 'ACC',
    description: 'Void (reverse) a receipt or payment voucher.',
  },
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: PERMISSIONS.map((permission) => permission.code),
  CFO: PERMISSIONS.map((permission) => permission.code),
  HQ_ACCOUNTANT: PERMISSIONS.map((permission) => permission.code),
  ACCOUNTANT: PERMISSIONS.map((permission) => permission.code),
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const permission of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({
          ...permission,
          is_active: true,
        })
        .onConflict('code')
        .merge({
          name: permission.name,
          owner_module: permission.owner_module,
          description: permission.description,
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

      const permissionRows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', permissionCodes);

      if (permissionRows.length !== permissionCodes.length) {
        throw new Error(`ACC permissions for ${roleCode} were not all found`);
      }

      await trx('sec_role_permissions')
        .withSchema(APP_SCHEMA)
        .insert(
          permissionRows.map((row) => ({
            role_id: role.id,
            permission_id: row.id,
            effect: 'allow',
          })),
        )
        .onConflict(['role_id', 'permission_id'])
        .merge({
          effect: 'allow',
        });
    }
  });
}
