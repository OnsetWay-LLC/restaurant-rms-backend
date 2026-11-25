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
 * MKT — marketing campaigns and messaging (2026-11-02). Runs after 058.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'marketing.settings.view',
    'View Marketing Settings',
    'View send windows, frequency cap, costs.',
  ],
  [
    'marketing.settings.manage',
    'Manage Marketing Settings',
    'Change send windows, frequency cap, channel costs and attribution window (compliance).',
  ],
  [
    'marketing.provider.manage',
    'Manage Messaging Providers',
    'Configure message providers, credentials and credit.',
  ],
  [
    'marketing.consent.view',
    'View Marketing Consents',
    'View marketing consent state and history.',
  ],
  [
    'marketing.consent.manage',
    'Manage Marketing Consents',
    'Record and withdraw marketing consent on behalf of a customer.',
  ],
  [
    'marketing.suppression.view',
    'View Suppression List',
    'View and export the do-not-contact list.',
  ],
  [
    'marketing.suppression.manage',
    'Manage Suppression List',
    'Add or import suppression entries.',
  ],
  [
    'marketing.suppression.remove',
    'Lift Suppression',
    'Lift a suppression entry (reason required).',
  ],
  [
    'marketing.template.view',
    'View Message Templates',
    'View message templates.',
  ],
  [
    'marketing.template.manage',
    'Manage Message Templates',
    'Create and edit message templates.',
  ],
  [
    'marketing.campaign.view',
    'View Campaigns',
    'View campaigns and their messages.',
  ],
  [
    'marketing.campaign.create',
    'Create Campaigns',
    'Create and edit draft campaigns and preview recipients.',
  ],
  [
    'marketing.campaign.launch',
    'Launch Campaigns',
    'Launch, schedule, pause and resume campaigns.',
  ],
  [
    'marketing.campaign.cancel',
    'Cancel Campaigns',
    'Cancel a scheduled or running campaign.',
  ],
  [
    'marketing.automation.view',
    'View Automations',
    'View automations and enrollments.',
  ],
  [
    'marketing.automation.manage',
    'Manage Automations',
    'Create and edit occasion-triggered automations.',
  ],
  [
    'marketing.automation.activate',
    'Activate Automations',
    'Activate or pause automations.',
  ],
  [
    'marketing.budget.manage',
    'Manage Marketing Budgets',
    'Set monthly marketing spend caps and view spend.',
  ],
  [
    'marketing.analytics.view',
    'View Campaign Analytics',
    'View campaign delivery and revenue reports.',
  ],
  [
    'marketing.analytics.view_margin',
    'View Campaign Margin and Cost',
    'View cost, margin and ROI of campaigns; recompute attribution.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const VIEW_ALL = [
  'marketing.settings.view',
  'marketing.consent.view',
  'marketing.suppression.view',
  'marketing.template.view',
  'marketing.campaign.view',
  'marketing.automation.view',
  'marketing.analytics.view',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL.filter((c) => c !== 'marketing.provider.manage'),
  BRANCH_MANAGER: [
    ...VIEW_ALL,
    'marketing.campaign.create',
    'marketing.consent.manage',
  ],
  SHIFT_SUPERVISOR: ['marketing.consent.view', 'marketing.consent.manage'],
  CASHIER: ['marketing.consent.manage'],
  ACCOUNTANT: [...VIEW_ALL, 'marketing.analytics.view_margin'],
  HQ_ACCOUNTANT: [
    ...VIEW_ALL,
    'marketing.analytics.view_margin',
    'marketing.budget.manage',
  ],
  CFO: [
    ...VIEW_ALL,
    'marketing.analytics.view_margin',
    'marketing.budget.manage',
  ],
  AUDITOR: [...VIEW_ALL, 'marketing.analytics.view_margin'],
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
          owner_module: 'MKT',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'MKT', is_active: true });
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
          `Marketing permissions for ${roleCode} were not all found`,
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
