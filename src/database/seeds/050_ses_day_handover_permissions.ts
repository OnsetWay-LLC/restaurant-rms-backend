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
 * SES-2 (2026-10-29) — end of day and cash handover. Runs after 049.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'ses.business-day.update',
    'Close Business Day',
    'Close the business day of a branch.',
  ],
  [
    'ses.business-day.approve',
    'Approve Late Day Close',
    'Close an old business day out of order.',
  ],
  [
    'ses.handover.create',
    'Hand Over Cash',
    'Hand cash over to the treasurer and link the bank deposit.',
  ],
  [
    'ses.handover.view',
    'View Cash Handovers',
    'View cash handovers and their deposit status.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: ALL,
  SHIFT_SUPERVISOR: [
    'ses.business-day.update',
    'ses.handover.create',
    'ses.handover.view',
  ],
  CASHIER: ['ses.handover.create', 'ses.handover.view'],
  AUDITOR: ['ses.handover.view'],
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
          owner_module: 'SES',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'SES', is_active: true });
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
        throw new Error(`SES permissions for ${roleCode} were not all found`);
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
