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
 * POS-1b (2026-10-29) — discounts and comps. Runs after 051.
 * apply = may request one (above your cap an approver PIN is needed);
 * approve = may approve it by PIN. Caps per role live in pos_discount_policy.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'pos.discount.apply',
    'Apply POS Discounts',
    'Apply a discount to an order or a line (up to your cap).',
  ],
  [
    'pos.discount.approve',
    'Approve POS Discounts',
    'Approve a discount above the requester cap by PIN.',
  ],
  [
    'pos.comp.apply',
    'Apply POS Comps',
    'Give items or an order free (hospitality) with approval.',
  ],
  [
    'pos.comp.approve',
    'Approve POS Comps',
    'Approve a comp by PIN, within your daily limit.',
  ],
  [
    'pos.discount.policy.manage',
    'Manage Discount Policy',
    'Set discount caps and comp limits per role.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);
const MANAGER = [
  'pos.discount.apply',
  'pos.discount.approve',
  'pos.comp.apply',
  'pos.comp.approve',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: [...MANAGER, 'pos.discount.policy.manage'],
  SHIFT_SUPERVISOR: MANAGER,
  CASHIER: ['pos.discount.apply', 'pos.comp.apply'],
  WAITER: ['pos.discount.apply', 'pos.comp.apply'],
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
          owner_module: 'POS',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'POS', is_active: true });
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
          `POS discount permissions for ${roleCode} were not all found`,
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
