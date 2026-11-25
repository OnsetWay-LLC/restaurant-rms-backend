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
 * POS wave (W2_POS). Idempotent upserts like 064.
 * pos.quicknote.manage (FR-POS-044), pos.plu.manage (FR-POS-035),
 * pos.waste.view (FR-POS-054). Everything else of the wave reuses existing
 * permissions (pos.order.update / create, pos.void.apply / approve,
 * pos.kitchen.view / update, pos.settings.manage).
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'pos.quicknote.manage',
    'Manage POS Quick Notes',
    'Create, edit and remove the quick-notes catalog used when taking orders.',
  ],
  [
    'pos.plu.manage',
    'Manage POS Quick Codes',
    'Assign and remove PLU quick codes of menu items per branch.',
  ],
  [
    'pos.waste.view',
    'View POS Waste Log',
    'View the food thrown away after the kitchen made it (voids with waste).',
  ],
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ['pos.quicknote.manage', 'pos.plu.manage', 'pos.waste.view'],
  GENERAL_MANAGER: ['pos.quicknote.manage', 'pos.plu.manage', 'pos.waste.view'],
  BRANCH_MANAGER: ['pos.quicknote.manage', 'pos.plu.manage', 'pos.waste.view'],
  SHIFT_SUPERVISOR: ['pos.quicknote.manage', 'pos.waste.view'],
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
          `POS wave permissions for ${roleCode} were not all found`,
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
