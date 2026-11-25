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
 * QLT (K4_QLT): quality, waste, HACCP, trace / recall, staff meals,
 * complaints, compliance index, variance, alerts, segregation of duties.
 * Idempotent upsert; runs after 078.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'qlt.waste_reason.view',
    'View Waste Reasons',
    'View the approved waste reason catalogue.',
  ],
  [
    'qlt.waste_reason.configure',
    'Configure Waste Reasons',
    'Add, edit or deactivate waste reasons and their stages.',
  ],
  [
    'qlt.waste_policy.view',
    'View Waste Policy',
    'View the approval threshold per branch.',
  ],
  [
    'qlt.waste_policy.configure',
    'Configure Waste Policy',
    'Set the waste approval threshold per branch.',
  ],
  ['qlt.waste_log.view', 'View Waste Log', 'View waste records.'],
  ['qlt.waste_log.create', 'Create Waste Log', 'Record a waste event.'],
  [
    'qlt.waste_log.approve',
    'Approve Waste Log',
    'Approve or reject a waste record above the threshold.',
  ],
  ['qlt.waste_log.void', 'Void Waste Log', 'Reverse an approved waste record.'],
  [
    'qlt.haccp.configure',
    'Configure HACCP',
    'Manage HACCP templates and control points.',
  ],
  [
    'qlt.haccp_check.view',
    'View HACCP Checks',
    'View control points and temperature readings.',
  ],
  [
    'qlt.haccp_check.create',
    'Record HACCP Check',
    'Record a temperature reading or a correction.',
  ],
  [
    'qlt.traceability.view',
    'View Traceability',
    'Forward and backward batch / order trace.',
  ],
  ['qlt.batch_hold.view', 'View Batch Holds', 'View batch holds and recalls.'],
  ['qlt.batch_hold.create', 'Create Batch Hold', 'Put a batch on hold.'],
  ['qlt.batch_hold.release', 'Release Batch Hold', 'Release a hold.'],
  [
    'qlt.batch_hold.escalate',
    'Escalate To Recall',
    'Escalate a hold to a formal recall.',
  ],
  ['qlt.batch_hold.close', 'Close Recall', 'Close a recall with a reason.'],
  [
    'qlt.staff_meal.view',
    'View Staff Meals',
    'View staff meals, hospitality and courtesies.',
  ],
  [
    'qlt.staff_meal.create',
    'Record Staff Meal',
    'Record a staff meal, hospitality or courtesy.',
  ],
  [
    'qlt.staff_meal.approve',
    'Approve Staff Meal',
    'Approve or reject a record above the limits.',
  ],
  ['qlt.staff_meal.void', 'Void Staff Meal', 'Reverse an approved record.'],
  [
    'qlt.staff_meal_limit.configure',
    'Configure Staff Meal Limits',
    'Set daily and monthly limits.',
  ],
  [
    'qlt.complaint.view',
    'View Complaints',
    'View quality complaints and returns.',
  ],
  [
    'qlt.complaint.create',
    'Create Complaint',
    'Record a quality complaint or return.',
  ],
  [
    'qlt.complaint.resolve',
    'Resolve Complaint',
    'Investigate and close a complaint.',
  ],
  [
    'qlt.recipe_compliance.view',
    'View Recipe Compliance',
    'View the recipe compliance index.',
  ],
  [
    'qlt.recipe_compliance.create',
    'Record Recipe Compliance',
    'Record a recipe compliance check.',
  ],
  [
    'qlt.variance.view',
    'View Daily Variance',
    'View the theoretical vs actual variance.',
  ],
  [
    'qlt.variance.compute',
    'Compute Daily Variance',
    'Run the daily variance for a branch and date.',
  ],
  [
    'qlt.cost_allocation.view',
    'View Cost Allocation',
    'Where does every penny go dashboard.',
  ],
  [
    'qlt.segregation_rule.view',
    'View Segregation Rules',
    'View the segregation of duties matrix.',
  ],
  [
    'qlt.segregation_rule.configure',
    'Configure Segregation Rules',
    'Enable, disable or add branch exceptions.',
  ],
  ['qlt.alert.view', 'View Quality Alerts', 'View the unified quality alerts.'],
  [
    'qlt.alert.acknowledge',
    'Acknowledge Quality Alerts',
    'Acknowledge an alert (stops escalation).',
  ],
  [
    'qlt.alert.configure',
    'Configure Quality Alerts',
    'Alert rules and escalation times; receives escalations.',
  ],
  [
    'qlt.settings.view',
    'View Quality Settings',
    'View thresholds of the quality module.',
  ],
  [
    'qlt.settings.configure',
    'Configure Quality Settings',
    'Change thresholds of the quality module.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);
const VIEW = ALL.filter((c) => c.endsWith('.view'));

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: ALL.filter(
    (c) =>
      ![
        'qlt.segregation_rule.configure',
        'qlt.settings.configure',
        'qlt.alert.configure',
        'qlt.waste_policy.configure',
      ].includes(c),
  ),
  SHIFT_SUPERVISOR: [
    'qlt.waste_reason.view',
    'qlt.waste_log.view',
    'qlt.waste_log.create',
    'qlt.haccp_check.view',
    'qlt.haccp_check.create',
    'qlt.traceability.view',
    'qlt.staff_meal.view',
    'qlt.staff_meal.create',
    'qlt.complaint.view',
    'qlt.complaint.create',
    'qlt.recipe_compliance.view',
    'qlt.recipe_compliance.create',
    'qlt.alert.view',
    'qlt.alert.acknowledge',
  ],
  KITCHEN: [
    'qlt.waste_reason.view',
    'qlt.waste_log.view',
    'qlt.waste_log.create',
    'qlt.haccp_check.view',
    'qlt.haccp_check.create',
    'qlt.recipe_compliance.view',
    'qlt.recipe_compliance.create',
    'qlt.complaint.view',
    'qlt.alert.view',
  ],
  STOREKEEPER: [
    'qlt.waste_reason.view',
    'qlt.waste_log.view',
    'qlt.waste_log.create',
    'qlt.haccp_check.view',
    'qlt.haccp_check.create',
    'qlt.traceability.view',
    'qlt.batch_hold.view',
    'qlt.alert.view',
  ],
  CASHIER: ['qlt.complaint.view', 'qlt.complaint.create'],
  WAITER: ['qlt.complaint.view', 'qlt.complaint.create'],
  ACCOUNTANT: VIEW,
  AUDITOR: VIEW,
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
          owner_module: 'QLT',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'QLT', is_active: true });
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
          `Quality permissions for ${roleCode} were not all found`,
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
