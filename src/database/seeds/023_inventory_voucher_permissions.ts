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
 * Inventory vouchers — permissions and the default voucher types
 * (is_system: the owner may rename / deactivate them, not delete or
 * change their effect). Existing types are never overwritten.
 * OWNER: all. BRANCH_MANAGER / STOREKEEPER: view, create, post.
 */
const PERMISSIONS = [
  {
    code: 'inv.voucher_type.manage',
    name: 'Manage Voucher Types',
    owner_module: 'INV',
    description: 'Add, rename and deactivate inventory voucher types.',
  },
  {
    code: 'inv.voucher.view',
    name: 'View Inventory Vouchers',
    owner_module: 'INV',
    description: 'View inventory in / out vouchers.',
  },
  {
    code: 'inv.voucher.create',
    name: 'Create Inventory Vouchers',
    owner_module: 'INV',
    description: 'Create, edit and cancel draft vouchers.',
  },
  {
    code: 'inv.voucher.post',
    name: 'Post Inventory Vouchers',
    owner_module: 'INV',
    description: 'Post vouchers to stock and accounting.',
  },
  {
    code: 'inv.voucher.reverse',
    name: 'Reverse Inventory Vouchers',
    owner_module: 'INV',
    description: 'Reverse posted vouchers.',
  },
];

const VOUCHER_TYPES = [
  {
    code: 'KITCHEN_ISSUE',
    name: 'صرف للمطبخ',
    direction: 'out',
    base_effect: 'issue',
    sort_order: 10,
  },
  {
    code: 'HOSPITALITY',
    name: 'ضيافة',
    direction: 'out',
    base_effect: 'issue',
    sort_order: 20,
  },
  {
    code: 'SAMPLES',
    name: 'عينات',
    direction: 'out',
    base_effect: 'issue',
    sort_order: 30,
  },
  {
    code: 'WASTE',
    name: 'هدر',
    direction: 'out',
    base_effect: 'waste',
    sort_order: 40,
  },
  {
    code: 'DAMAGED',
    name: 'تالف',
    direction: 'out',
    base_effect: 'waste',
    sort_order: 50,
  },
  {
    code: 'EXPIRED',
    name: 'منتهي الصلاحية',
    direction: 'out',
    base_effect: 'waste',
    sort_order: 60,
  },
  {
    code: 'SHORTAGE',
    name: 'تسوية بالنقص',
    direction: 'out',
    base_effect: 'adjustment',
    sort_order: 70,
  },
  {
    code: 'PURCHASE',
    name: 'شراء من مورد',
    direction: 'in',
    base_effect: 'purchase',
    sort_order: 10,
  },
  {
    code: 'OPENING',
    name: 'رصيد افتتاحي',
    direction: 'in',
    base_effect: 'opening',
    sort_order: 20,
  },
  {
    code: 'KITCHEN_RETURN',
    name: 'مرتجع من المطبخ',
    direction: 'in',
    base_effect: 'adjustment',
    sort_order: 30,
  },
  {
    code: 'SURPLUS',
    name: 'تسوية بالزيادة',
    direction: 'in',
    base_effect: 'adjustment',
    sort_order: 40,
  },
];

const DAILY = ['inv.voucher.view', 'inv.voucher.create', 'inv.voucher.post'];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: PERMISSIONS.map((permission) => permission.code),
  BRANCH_MANAGER: DAILY,
  STOREKEEPER: DAILY,
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    await trx('inv_voucher_types')
      .withSchema(APP_SCHEMA)
      .insert(
        VOUCHER_TYPES.map((type) => ({
          ...type,
          is_system: true,
          is_active: true,
        })),
      )
      .onConflict('code')
      .ignore();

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
        throw new Error(
          `INV voucher permissions for ${roleCode} were not all found`,
        );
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
