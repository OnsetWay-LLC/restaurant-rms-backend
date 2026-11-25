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
 * X1_REMAINING (2026-11-10): permissions of the closing wave. Reserved seed 098.
 * Idempotent; a role that does not exist is skipped.
 *  - crm.consent.view   : the POS create-customer screen reads the consent text
 *  - crm.audit.view     : read the CRM audit trail (health data inside: managers only)
 *  - pos.table_hold.override : open a table a booked reservation holds (mode block)
 *  - pos.blacklist.override  : attach / charge a blacklisted customer (mode block)
 *  - prd.pick.override  : choose the batches of a production pick by hand (BR-PRD-02)
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'crm.consent.view',
    'View Consent Text',
    'Read the current customer consent text and version (POS create-customer screen).',
    'CRM',
  ],
  [
    'crm.audit.view',
    'View CRM Audit Trail',
    'Read the CRM audit trail (who changed what, before and after).',
    'CRM',
  ],
  [
    'pos.table_hold.override',
    'Override Table Reservation Hold',
    'Open a dine-in order on a table that a booked reservation holds.',
    'POS',
  ],
  [
    'pos.blacklist.override',
    'Override Customer Blacklist',
    'Attach or charge a blacklisted customer on a POS order.',
    'POS',
  ],
  [
    'prd.pick.override',
    'Override Production Pick Batches',
    'Choose the batches of a production pick list by hand instead of the FEFO / FIFO suggestion.',
    'PRD',
  ],
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: [
    'crm.consent.view',
    'crm.audit.view',
    'pos.table_hold.override',
    'pos.blacklist.override',
    'prd.pick.override',
  ],
  GENERAL_MANAGER: [
    'crm.consent.view',
    'crm.audit.view',
    'pos.table_hold.override',
    'pos.blacklist.override',
    'prd.pick.override',
  ],
  BRANCH_MANAGER: [
    'crm.consent.view',
    'crm.audit.view',
    'pos.table_hold.override',
    'pos.blacklist.override',
    'prd.pick.override',
  ],
  KITCHEN_MANAGER: ['prd.pick.override'],
  SHIFT_SUPERVISOR: ['crm.consent.view', 'pos.table_hold.override'],
  CASHIER: ['crm.consent.view'],
  WAITER: ['crm.consent.view'],
  AUDITOR: ['crm.audit.view'],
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
        throw new Error(
          `X1_REMAINING permissions for ${roleCode} were not all found`,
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
