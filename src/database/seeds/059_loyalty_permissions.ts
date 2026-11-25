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
 * LOY (2026-11-02) — loyalty points and gift cards. Runs after 058.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'loy.view',
    'View Loyalty',
    "View a customer's loyalty tier (and balance with loy.redeem), the rewards and the settings.",
  ],
  [
    'loy.redeem',
    'Redeem Loyalty Points',
    'Enroll customers, set their PIN, see the full balance and redeem points at the till.',
  ],
  [
    'loy.adjust',
    'Adjust Loyalty Points',
    'Add or remove points by hand (within the cap), extend a lot expiry, recompute a balance.',
  ],
  [
    'loy.settings',
    'Configure Loyalty',
    'Owner: program rules, branches, tier multipliers and approval of large adjustments.',
  ],
  [
    'loy.reports',
    'Loyalty Reports',
    'Movement, liability, exceptions, expiring points and other loyalty reports.',
  ],
  [
    'loy.tier.grant',
    'Grant Loyalty Tier',
    'Owner: grant a tier by hand with an expiry date.',
  ],
  [
    'loy.reward.manage',
    'Manage Loyalty Rewards',
    'Create and edit rewards, bonus rules and category earn rates.',
  ],
  [
    'giftcard.view',
    'View Gift Cards',
    'Search gift cards and read their ledger (numbers are masked).',
  ],
  ['giftcard.issue', 'Issue Gift Cards', 'Sell and activate gift cards.'],
  [
    'giftcard.promo',
    'Issue Promotional Gift Cards',
    'Issue a gift card without payment, with a reason.',
  ],
  [
    'giftcard.redeem',
    'Redeem Gift Cards',
    'Check a gift card balance and pay with it.',
  ],
  [
    'giftcard.reload',
    'Reload Gift Cards',
    'Add value to a reloadable gift card.',
  ],
  [
    'giftcard.block',
    'Block Gift Cards',
    'Block, unblock, void and replace gift cards.',
  ],
  [
    'giftcard.batch.manage',
    'Manage Gift Card Types and Batches',
    'Define gift card types and create physical batches.',
  ],
  [
    'giftcard.cash_refund',
    'Refund Gift Card Balance in Cash',
    'Pay back a small remaining balance in cash where the settings allow it.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const VIEW_REPORTS = ['loy.view', 'loy.reports', 'giftcard.view'];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL.filter(
    (c) => c !== 'loy.tier.grant' && c !== 'loy.settings',
  ),
  BRANCH_MANAGER: [
    'loy.view',
    'loy.redeem',
    'loy.adjust',
    'loy.reports',
    'loy.reward.manage',
    'giftcard.view',
    'giftcard.issue',
    'giftcard.redeem',
    'giftcard.reload',
    'giftcard.block',
    'giftcard.cash_refund',
  ],
  SHIFT_SUPERVISOR: [
    'loy.view',
    'loy.redeem',
    'giftcard.view',
    'giftcard.issue',
    'giftcard.redeem',
    'giftcard.reload',
  ],
  CASHIER: [
    'loy.view',
    'loy.redeem',
    'giftcard.view',
    'giftcard.issue',
    'giftcard.redeem',
  ],
  WAITER: ['loy.view'],
  ACCOUNTANT: VIEW_REPORTS,
  HQ_ACCOUNTANT: VIEW_REPORTS,
  CFO: VIEW_REPORTS,
  AUDITOR: VIEW_REPORTS,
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
          owner_module: 'LOY',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'LOY', is_active: true });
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
          `Loyalty permissions for ${roleCode} were not all found`,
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
