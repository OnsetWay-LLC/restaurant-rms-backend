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
 * N6_ORG (2026-11-09): organization governance (account requests, policies,
 * cost centres, dimensions, intercompany, consolidation, activation,
 * restructure, tax identities). Reserved seed 089. Idempotent. A role that
 * does not exist in the database is skipped (not an error).
 */
const PERMISSIONS: [string, string, string, string][] = [
  [
    'org.account_request.view',
    'View Account Requests',
    'See sub-account requests of the branches in scope.',
    'ORG',
  ],
  [
    'org.account_request.create',
    'Create Account Requests',
    'Ask the head office for a new sub-account.',
    'ORG',
  ],
  [
    'org.account_request.approve',
    'Decide Account Requests',
    'Approve (creates the account) or reject branch account requests.',
    'ORG',
  ],
  [
    'org.account_request.escalate',
    'Receive Account Request Escalations',
    'Gets the reminder when an account request is not decided in time.',
    'ORG',
  ],
  [
    'org.policy.view',
    'View Policies',
    'View policies, overrides, history and the policy audit.',
    'ORG',
  ],
  [
    'org.policy.configure',
    'Configure Policies',
    'Define and change inherited policies.',
    'ORG',
  ],
  [
    'org.policy.override.request',
    'Request Policy Override',
    'Ask for a governed override of a policy for a branch.',
    'ORG',
  ],
  [
    'org.policy.override.approve',
    'Approve Policy Override',
    'Approve, reject, end or extend a policy override.',
    'ORG',
  ],
  [
    'org.cost_center.view',
    'View Cost Centres',
    'View the cost-centre tree.',
    'ORG',
  ],
  [
    'org.cost_center.manage',
    'Manage Cost Centres',
    'Create, rename, deactivate and delete cost centres.',
    'ORG',
  ],
  [
    'org.segment.view',
    'View Analytical Dimensions',
    'View dimensions, values and tags.',
    'ORG',
  ],
  [
    'org.segment.manage',
    'Manage Analytical Dimensions',
    'Create dimensions and values and tag documents.',
    'ORG',
  ],
  [
    'org.intercompany.view',
    'View Intercompany',
    'View intercompany transactions and reconciliations.',
    'ORG',
  ],
  [
    'org.intercompany.create',
    'Create Intercompany Transactions',
    'Record a Due-To / Due-From transaction between two branches.',
    'ORG',
  ],
  [
    'org.intercompany.reconcile',
    'Reconcile Intercompany',
    'Run and resolve intercompany reconciliation.',
    'ORG',
  ],
  [
    'org.consolidation.view',
    'View Consolidation',
    'View consolidation runs, statements and elimination entries.',
    'ORG',
  ],
  [
    'org.consolidation.generate',
    'Run Consolidation',
    'Run the consolidation of branch books.',
    'ORG',
  ],
  [
    'org.consolidation.export',
    'Export Consolidation',
    'Export the consolidated statements.',
    'ORG',
  ],
  [
    'org.activation.view',
    'View Module Activations',
    'See which module is active for which branch and until when.',
    'ORG',
  ],
  [
    'org.activation.configure',
    'Configure Module Activations',
    'Activate, extend or revoke a module for a branch.',
    'ORG',
  ],
  [
    'org.branch.restructure',
    'Restructure Branch Tree',
    'Move a branch under another parent from a date and manage contract linking rules.',
    'ORG',
  ],
  [
    'org.tax_identity.view',
    'View Branch Tax Identities',
    'View the legal / tax identity records of the branches.',
    'ORG',
  ],
  [
    'org.tax_identity.manage',
    'Manage Branch Tax Identities',
    'Add or change the legal / tax identity of a branch.',
    'ORG',
  ],
  [
    'org.settings.view',
    'View Organization Settings',
    'View governance settings.',
    'ORG',
  ],
  [
    'org.settings.configure',
    'Configure Organization Settings',
    'Change SLAs, notice days and the activation switch.',
    'ORG',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const VIEW_ALL = ALL.filter((code) => code.endsWith('.view'));

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  CFO: ALL.filter((code) => code !== 'org.activation.configure'),
  HQ_ACCOUNTANT: [
    ...VIEW_ALL,
    'org.account_request.create',
    'org.account_request.approve',
    'org.cost_center.manage',
    'org.segment.manage',
    'org.intercompany.create',
    'org.intercompany.reconcile',
    'org.consolidation.generate',
    'org.consolidation.export',
  ],
  ACCOUNTANT: [
    'org.account_request.view',
    'org.account_request.create',
    'org.cost_center.view',
    'org.segment.view',
    'org.intercompany.view',
    'org.intercompany.create',
    'org.policy.view',
  ],
  BRANCH_MANAGER: [
    'org.account_request.view',
    'org.account_request.create',
    'org.policy.view',
    'org.policy.override.request',
    'org.cost_center.view',
    'org.segment.view',
    'org.intercompany.view',
    'org.activation.view',
    'org.tax_identity.view',
  ],
  AUDITOR: [...VIEW_ALL, 'org.consolidation.export'],
  HR_MANAGER: ['org.cost_center.view', 'org.segment.view'],
  SHIFT_SUPERVISOR: [],
  CASHIER: [],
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
      if (permissionCodes.length === 0) {
        continue;
      }

      const role = await trx<RoleRow>('sec_roles')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .where({ code: roleCode })
        .first();

      if (!role) {
        continue;
      }

      const codes = [...new Set(permissionCodes)];
      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', codes);

      if (rows.length !== codes.length) {
        throw new Error(
          `N6_ORG permissions for ${roleCode} were not all found`,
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
