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
 * PPL production planning + recipe change cycle (wave 2, K3_PPL).
 * Idempotent upsert; runs after 077. CFO approval and recipe rollback are
 * separate permissions (BR-PPL-15, segregation of duties).
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'ppl.settings.view',
    'View Planning Settings',
    'View production planning and recipe change settings.',
  ],
  [
    'ppl.settings.configure',
    'Configure Planning Settings',
    'Edit CFO threshold, sensory pass score, monitoring and alert rules.',
  ],
  [
    'ppl.config.manage',
    'Manage Planning Parameters',
    'Edit item batch/shelf-life/MOQ parameters, recipe station times and station capacity.',
  ],
  [
    'ppl.plan.view',
    'View Production Plans',
    'View production plans, requirements, schedules and prep sheets.',
  ],
  [
    'ppl.plan.create',
    'Create Production Plans',
    'Create production plans and their lines.',
  ],
  [
    'ppl.plan.update',
    'Update Production Plans',
    'Edit plan lines, cancel, close or revise a plan.',
  ],
  [
    'ppl.plan.approve',
    'Approve Production Plans',
    'Approve a draft production plan.',
  ],
  [
    'ppl.plan.freeze',
    'Freeze Production Plans',
    'Freeze an approved plan and snapshot its recipes.',
  ],
  [
    'ppl.requirement.manage',
    'Manage Plan Requirements',
    'Calculate net requirements and generate purchase/transfer suggestions.',
  ],
  [
    'ppl.schedule.manage',
    'Manage Production Schedule',
    'Schedule plan lines on stations and shifts, reschedule, override capacity.',
  ],
  [
    'ppl.prepsheet.view',
    'View Prep Sheets',
    'View prep sheets of a station and shift.',
  ],
  [
    'ppl.prepsheet.issue',
    'Issue Prep Sheets',
    'Generate and issue prep sheets.',
  ],
  [
    'ppl.execution.manage',
    'Manage Plan Execution',
    'Link plan lines to production and sync actual output.',
  ],
  [
    'ppl.recipe_change.view',
    'View Recipe Change Proposals',
    'View recipe change proposals and their history.',
  ],
  [
    'ppl.recipe_change.manage',
    'Manage Recipe Change Proposals',
    'Propose a recipe change, trial batches, sensory evaluations and training sessions.',
  ],
  [
    'ppl.recipe_change.approve_chef',
    'Approve Recipe Change (Executive Chef)',
    'Executive chef decision on a recipe change proposal.',
  ],
  [
    'ppl.recipe_change.approve_cfo',
    'Approve Recipe Change (CFO)',
    'CFO decision on a recipe change above the cost threshold.',
  ],
  [
    'ppl.recipe_change.publish',
    'Publish Recipe Change',
    'Publish an approved recipe change as the current recipe version.',
  ],
  [
    'ppl.recipe.rollback',
    'Rollback Recipe Version',
    'Roll a published recipe change back to the previous version.',
  ],
  [
    'ppl.clarity.view',
    'View Kitchen Clarity (Station)',
    'View the kitchen clarity dashboard for the user own station.',
  ],
  [
    'ppl.clarity.view_branch',
    'View Kitchen Clarity (Branch)',
    'View the kitchen clarity dashboard for the whole branch.',
  ],
  [
    'ppl.waste.attribute',
    'Attribute Waste Root Cause',
    'Attribute waste incidents to a root cause.',
  ],
  [
    'ppl.action.manage',
    'Manage Improvement Actions',
    'Create and update kitchen improvement actions.',
  ],
  [
    'ppl.alert.view',
    'View Planning Alerts',
    'View and resolve planning alerts.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  KITCHEN_MANAGER: ALL.filter(
    (code) => code !== 'ppl.recipe_change.approve_cfo',
  ),
  BRANCH_MANAGER: [
    'ppl.settings.view',
    'ppl.plan.view',
    'ppl.plan.create',
    'ppl.plan.update',
    'ppl.plan.approve',
    'ppl.plan.freeze',
    'ppl.requirement.manage',
    'ppl.schedule.manage',
    'ppl.prepsheet.view',
    'ppl.prepsheet.issue',
    'ppl.execution.manage',
    'ppl.recipe_change.view',
    'ppl.clarity.view_branch',
    'ppl.waste.attribute',
    'ppl.action.manage',
    'ppl.alert.view',
  ],
  CHEF: [
    'ppl.settings.view',
    'ppl.plan.view',
    'ppl.plan.create',
    'ppl.plan.update',
    'ppl.prepsheet.view',
    'ppl.prepsheet.issue',
    'ppl.execution.manage',
    'ppl.recipe_change.view',
    'ppl.recipe_change.manage',
    'ppl.clarity.view',
    'ppl.waste.attribute',
    'ppl.action.manage',
    'ppl.alert.view',
  ],
  KITCHEN: ['ppl.plan.view', 'ppl.prepsheet.view', 'ppl.clarity.view'],
  CFO: [
    'ppl.settings.view',
    'ppl.plan.view',
    'ppl.recipe_change.view',
    'ppl.recipe_change.approve_cfo',
    'ppl.clarity.view_branch',
    'ppl.alert.view',
  ],
  ACCOUNTANT: ['ppl.settings.view', 'ppl.plan.view', 'ppl.recipe_change.view'],
  HQ_ACCOUNTANT: [
    'ppl.settings.view',
    'ppl.plan.view',
    'ppl.recipe_change.view',
  ],
  INVENTORY_MANAGER: ['ppl.plan.view', 'ppl.requirement.manage'],
  PURCHASING_OFFICER: ['ppl.plan.view', 'ppl.requirement.manage'],
  AUDITOR: [
    'ppl.settings.view',
    'ppl.plan.view',
    'ppl.recipe_change.view',
    'ppl.alert.view',
  ],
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
          owner_module: 'PPL',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'PPL', is_active: true });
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

      const codes = [...new Set(permissionCodes)];
      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', codes);

      if (rows.length !== codes.length) {
        throw new Error(
          `Planning permissions for ${roleCode} were not all found`,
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
