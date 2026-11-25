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
 * K1_KDS (2026-11-05) — kitchen display tickets, course fire, bump / recall,
 * rush mode, kitchen printing. Idempotent upsert; runs after 075.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'kds.ticket.view',
    'View KDS Tickets',
    'View kitchen tickets, the station load overview and the event log.',
  ],
  [
    'kds.ticket.start',
    'Start KDS Item',
    'Mark a kitchen item as cooking (records started_at).',
  ],
  [
    'kds.ticket.bump',
    'Bump KDS Item',
    'Mark an item ready, bump it off the screen and recall it inside the recall window.',
  ],
  [
    'kds.ticket.recall',
    'Recall KDS Item After Window',
    'Recall a bumped item after the standard recall window (head chef).',
  ],
  [
    'kds.ticket.prioritize',
    'Prioritize KDS Ticket',
    'Mark a ticket rush / high priority and move it between stations.',
  ],
  [
    'kds.ticket.void-confirm',
    'Confirm Void During Prep',
    'Confirm or reject a void_requested item after cooking started.',
  ],
  ['kds.course.fire', 'Fire / Hold Course', 'Fire or hold a course manually.'],
  [
    'kds.station.configure',
    'Configure KDS Stations',
    'Change KDS settings, station targets, rush mode and station printers.',
  ],
  [
    'kds.printer.manage',
    'Manage Kitchen Printers',
    'Create and edit kitchen printers and test them.',
  ],
  [
    'kds.print.view',
    'View Kitchen Print Jobs',
    'View kitchen print jobs and printer health.',
  ],
  [
    'kds.print.reprint',
    'Reprint Kitchen Ticket',
    'Reprint a kitchen ticket (stamped REPRINT).',
  ],
  [
    'kds.item.report-86',
    'Report Item 86 From KDS',
    'Mark a menu item as out of stock from the kitchen screen.',
  ],
  [
    'kds.item.report-waste',
    'Report Waste From KDS',
    'Record waste against a kitchen item from the kitchen screen.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const COOK = [
  'kds.ticket.view',
  'kds.ticket.start',
  'kds.ticket.bump',
  'kds.print.view',
  'kds.item.report-86',
  'kds.item.report-waste',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: ALL,
  KITCHEN_MANAGER: ALL,
  SHIFT_SUPERVISOR: [
    ...COOK,
    'kds.ticket.recall',
    'kds.ticket.prioritize',
    'kds.ticket.void-confirm',
    'kds.course.fire',
    'kds.print.reprint',
  ],
  CHEF: [...COOK, 'kds.ticket.void-confirm', 'kds.print.reprint'],
  WAITER: ['kds.ticket.view', 'kds.course.fire', 'kds.print.reprint'],
  CASHIER: ['kds.ticket.view', 'kds.course.fire'],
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
          owner_module: 'KDS',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'KDS', is_active: true });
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
        throw new Error(`KDS permissions for ${roleCode} were not all found`);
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
