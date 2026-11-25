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
 * N4_RET_RTG (2026-11-09). Runs after 086.
 *  RET: ret.settings.manage (disposition / restock policy per branch), ret.report.view, ret.effect.retry (re-run a failed stock return)
 *  RTG: rating view / staff-identity view / staff entry / reply / moderation, reports, settings, link creation, platform ingestion, alert recipients
 * Creating a return itself reuses pos.refund.create (or a manager PIN) and pos.invoice.view.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'ret.settings.manage',
    'Manage Return Settings',
    'Set per branch whether returned items go back to stock, the default disposition and the waste reasons.',
  ],
  [
    'ret.report.view',
    'View Returns Report',
    'See returns by reason, disposition, item and payment method, and the cash that left the drawer.',
  ],
  [
    'ret.effect.retry',
    'Retry Return Stock Posting',
    'Re-run the stock return of a refund whose automatic restock failed.',
  ],
  [
    'rtg.rating.view',
    'View Ratings',
    'See customer ratings and comments (staff names are hidden without rtg.rating.view_staff).',
  ],
  [
    'rtg.rating.view_staff',
    'View Ratings By Employee',
    'See which waiter each rating belongs to and the waiter ratings report.',
  ],
  [
    'rtg.rating.create',
    'Enter Rating For Customer',
    'Enter a customer rating of an order on behalf of the customer (staff entered).',
  ],
  [
    'rtg.rating.respond',
    'Reply To Ratings',
    'Write or edit the restaurant reply to a rating.',
  ],
  [
    'rtg.rating.moderate',
    'Moderate Ratings',
    'Publish, hide, flag or remove a rating and review flagged ratings.',
  ],
  [
    'rtg.report.view',
    'View Ratings Reports',
    'Ratings dashboard, item and branch aggregates and CSV export.',
  ],
  [
    'rtg.settings.manage',
    'Manage Ratings Settings',
    'Link validity, low-rating thresholds, abuse protection and request dispatch per branch.',
  ],
  [
    'rtg.link.create',
    'Create Rating Link',
    'Get or create the rating link and QR of a closed order (for the receipt).',
  ],
  [
    'rtg.ingest.manage',
    'Ingest Platform Ratings',
    'Load ratings that came from delivery platforms.',
  ],
  [
    'rtg.alert.receive',
    'Receive Low Rating Alerts',
    'Receive the instant notification when a rating is at or under the alert threshold.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const MANAGER = ALL.filter((code) => code !== 'rtg.ingest.manage');

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: MANAGER,
  SHIFT_SUPERVISOR: [
    'ret.report.view',
    'rtg.rating.view',
    'rtg.rating.create',
    'rtg.rating.respond',
    'rtg.link.create',
    'rtg.alert.receive',
  ],
  CASHIER: ['rtg.rating.create', 'rtg.link.create'],
  ACCOUNTANT: ['ret.report.view', 'rtg.report.view'],
  HQ_ACCOUNTANT: ['ret.report.view', 'rtg.report.view'],
  CFO: ['ret.report.view', 'rtg.report.view', 'rtg.rating.view'],
  AUDITOR: ['ret.report.view', 'rtg.report.view', 'rtg.rating.view'],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const [code, name, description] of PERMISSIONS) {
      const ownerModule = code.startsWith('ret.') ? 'RET' : 'RTG';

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
        throw new Error(`${roleCode} role was not found`);
      }

      const codes = [...new Set(permissionCodes)];
      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', codes);

      if (rows.length !== codes.length) {
        throw new Error(
          `Returns and ratings permissions for ${roleCode} were not all found`,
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
