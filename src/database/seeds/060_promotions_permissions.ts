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
 * PRM (2026-11-02) — promotions engine and coupons. Runs after 058.
 *
 * BR-PRM-29 / BR-PRM-30: creating, changing, approving and publishing a
 * promotion, the stacking policy and the discount cap are head-office only.
 * Those permissions are flagged tenant_only (they can be granted at
 * restaurant level only, never on a single branch) and are given to no
 * branch role. A branch sees and uses promotions (view / evaluate) and asks
 * for an exception through the formal request.
 */
const PERMISSIONS: [string, string, string, boolean][] = [
  [
    'promotion.view',
    'View Promotions',
    'View promotions, usage and versions.',
    false,
  ],
  [
    'promotion.create',
    'Create Promotions',
    'Create a promotion (head office only).',
    true,
  ],
  [
    'promotion.update',
    'Update Promotions',
    'Edit a draft promotion or start a new version (head office only).',
    true,
  ],
  [
    'promotion.submit',
    'Submit Promotions',
    'Send a promotion for approval.',
    true,
  ],
  [
    'promotion.approve',
    'Approve Promotions',
    'Approve or reject a promotion and exception requests (head office only).',
    true,
  ],
  [
    'promotion.approve.finance',
    'Approve Promotions (Finance)',
    'Second, financial approval for deep or costly promotions.',
    true,
  ],
  [
    'promotion.publish',
    'Publish Promotions',
    'Publish, schedule, pause and resume promotions (head office only).',
    true,
  ],
  [
    'promotion.rollback',
    'Roll Back Promotions',
    'Go back to an earlier version of a promotion.',
    true,
  ],
  [
    'promotion.stacking.manage',
    'Manage Promotion Stacking',
    'Priority, exclusivity, groups and the conflict matrix (head office only).',
    true,
  ],
  [
    'promotion.settings.manage',
    'Manage Promotion Settings',
    'Total discount cap, manual discount policy, stacking mode and approval thresholds.',
    true,
  ],
  [
    'promotion.override_margin',
    'Override Promotion Margin',
    'Approve a promotion that goes under the minimum margin.',
    true,
  ],
  [
    'promotion.margin.manage',
    'Manage Margin Policies',
    'Set the minimum margin per tenant, category and item.',
    true,
  ],
  [
    'promotion.simulate',
    'Simulate Promotions',
    'Run a promotion over past orders before publishing.',
    false,
  ],
  [
    'promotion.evaluate',
    'Evaluate Promotions',
    'POS: price a cart with the promotions engine.',
    false,
  ],
  [
    'promotion.apply.manual',
    'Apply Promotion Manually',
    'POS: apply a promotion by hand with a reason and a manager.',
    false,
  ],
  [
    'promotion.exception.request',
    'Request Promotion Exception',
    'Branch manager: ask head office for a local exception.',
    false,
  ],
  [
    'promotion.report.view',
    'View Promotion Reports',
    'Performance, usage and budget reports.',
    false,
  ],
  [
    'promotion.audit.view',
    'View Promotion Audit',
    'Search the per-order promotion application log.',
    false,
  ],
  [
    'promotion.variance.review',
    'Review Offline Variances',
    'Review promotions applied offline that differ from the server.',
    false,
  ],
  [
    'report.promotion_cost.view',
    'View Promotion Cost Report',
    'Cost of promotions by promotion and branch.',
    false,
  ],
  ['coupon.view', 'View Coupons', 'View coupon codes and redemptions.', false],
  [
    'coupon.manage',
    'Manage Coupons',
    'Create, disable and enable coupon codes.',
    true,
  ],
  [
    'coupon.generate',
    'Generate Coupon Batches',
    'Generate a batch of unique coupon codes.',
    true,
  ],
  [
    'coupon.validate',
    'Validate Coupons',
    'POS: check a coupon code on a cart.',
    false,
  ],
  [
    'coupon.redeem',
    'Redeem Coupons',
    'POS: redeem a coupon on an order.',
    false,
  ],
];

const CODES = PERMISSIONS.map(([code]) => code);

const POS_USE = [
  'promotion.view',
  'promotion.evaluate',
  'coupon.validate',
  'coupon.redeem',
];

const FINANCE_VIEW = [
  'promotion.view',
  'promotion.report.view',
  'promotion.audit.view',
  'report.promotion_cost.view',
  'coupon.view',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: CODES,
  GENERAL_MANAGER: CODES,
  BRANCH_MANAGER: [
    ...POS_USE,
    'promotion.apply.manual',
    'promotion.exception.request',
    'promotion.report.view',
    'promotion.audit.view',
    'promotion.variance.review',
    'report.promotion_cost.view',
    'coupon.view',
  ],
  SHIFT_SUPERVISOR: [...POS_USE, 'promotion.apply.manual', 'coupon.view'],
  CASHIER: POS_USE,
  WAITER: ['promotion.view', 'promotion.evaluate', 'coupon.validate'],
  CFO: [
    ...FINANCE_VIEW,
    'promotion.approve.finance',
    'promotion.simulate',
    'promotion.variance.review',
    'promotion.margin.manage',
  ],
  HQ_ACCOUNTANT: [...FINANCE_VIEW, 'promotion.variance.review'],
  ACCOUNTANT: FINANCE_VIEW,
  AUDITOR: FINANCE_VIEW,
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const [code, name, description, tenantOnly] of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({
          code,
          name,
          description,
          owner_module: 'PRM',
          is_active: true,
          tenant_only: tenantOnly,
        })
        .onConflict('code')
        .merge({
          name,
          description,
          owner_module: 'PRM',
          is_active: true,
          tenant_only: tenantOnly,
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
        throw new Error(`PRM permissions for ${roleCode} were not all found`);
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
