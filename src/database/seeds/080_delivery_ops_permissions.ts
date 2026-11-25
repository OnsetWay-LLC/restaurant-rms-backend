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
 * D1_DLV (2026-11-05): delivery orders, dispatch, driver cash, platform
 * orders, statements, reconciliation, disputes, settlement cycles, tax
 * invoices and reports. Idempotent upsert; runs after 079.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'delivery.order.view',
    'View Delivery Orders',
    'View delivery orders, board and SLA.',
  ],
  [
    'delivery.order.create',
    'Create Delivery Orders',
    'Create internal delivery orders.',
  ],
  [
    'delivery.order.manage',
    'Manage Delivery Orders',
    'Move delivery orders through their states, record failures, retry, return, cancel.',
  ],
  [
    'delivery.address.change_late',
    'Change Address Late',
    'Change the address after the order left for delivery.',
  ],
  [
    'delivery.promise.adjust',
    'Adjust Promise Time',
    'Bump the promised time of a delivery order.',
  ],
  [
    'delivery.status.force',
    'Force Delivery Status',
    'Move a delivery order out of a final state.',
  ],
  [
    'delivery.retry.override',
    'Override Retry Limit',
    'Retry a failed delivery beyond the attempt limit.',
  ],
  [
    'delivery.dispatch.view',
    'View Dispatch Board',
    'View the dispatch board and batching suggestions.',
  ],
  [
    'delivery.dispatch.assign',
    'Assign Drivers',
    'Assign delivery orders to drivers and build trips.',
  ],
  [
    'delivery.float.issue',
    'Issue Driver Float',
    'Hand a cash float to a driver.',
  ],
  [
    'delivery.settlement.view',
    'View Driver Settlements',
    'View driver cash and daily settlements.',
  ],
  [
    'delivery.settlement.manage',
    'Settle Driver Cash',
    'Settle the cash of a driver at the end of the day.',
  ],
  [
    'delivery.settlement.approve_variance',
    'Approve Cash Variance',
    'Approve a driver cash variance above the tolerance.',
  ],
  [
    'delivery.provider_order.view',
    'View Platform Orders',
    'View platform orders and webhook events.',
  ],
  [
    'delivery.provider_order.manage',
    'Manage Platform Orders',
    'Enter, accept, reject and cancel platform orders.',
  ],
  [
    'delivery.provider_order.price_override',
    'Override Platform Prices',
    'Change platform order prices away from the price list.',
  ],
  [
    'delivery.statement.view',
    'View Platform Statements',
    'View imported platform statements.',
  ],
  [
    'delivery.statement.import',
    'Import Platform Statements',
    'Import platform statements and manage statement templates.',
  ],
  [
    'delivery.recon.view',
    'View Reconciliation',
    'View reconciliation results, open items and match rate.',
  ],
  [
    'delivery.recon.manage',
    'Run Reconciliation',
    'Run the three-way reconciliation and resolve or escalate differences.',
  ],
  [
    'delivery.dispute.manage',
    'Manage Disputes',
    'Open and follow disputes with a platform.',
  ],
  [
    'delivery.dispute.approve',
    'Approve Disputes',
    'Approve or reject disputes and write-offs.',
  ],
  [
    'delivery.cycle.view',
    'View Settlement Cycles',
    'View settlement cycles, aging and checklists.',
  ],
  [
    'delivery.cycle.post',
    'Post Settlement Cycles',
    'Preview and post the settlement journal entry and allocate bank receipts.',
  ],
  [
    'delivery.cycle.close',
    'Close Settlement Cycles',
    'Close a settlement cycle after the checklist passes.',
  ],
  [
    'delivery.tax_invoice.manage',
    'Manage Platform Tax Invoices',
    'Set the tax role of a platform and retry tax invoices.',
  ],
  [
    'delivery.report.view',
    'View Delivery Reports',
    'View SLA, platform performance and profitability reports.',
  ],
  [
    'delivery.ops.configure',
    'Configure Delivery Operations',
    'Change delivery settings and holidays.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const VIEW_ALL = [
  'delivery.order.view',
  'delivery.dispatch.view',
  'delivery.settlement.view',
  'delivery.provider_order.view',
  'delivery.statement.view',
  'delivery.recon.view',
  'delivery.cycle.view',
  'delivery.report.view',
];

const OPS = [
  'delivery.order.view',
  'delivery.order.create',
  'delivery.order.manage',
  'delivery.promise.adjust',
  'delivery.dispatch.view',
  'delivery.dispatch.assign',
  'delivery.float.issue',
  'delivery.settlement.view',
  'delivery.settlement.manage',
  'delivery.provider_order.view',
  'delivery.provider_order.manage',
  'delivery.report.view',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: [
    ...OPS,
    'delivery.address.change_late',
    'delivery.retry.override',
    'delivery.settlement.approve_variance',
    'delivery.statement.view',
    'delivery.recon.view',
    'delivery.cycle.view',
  ],
  SHIFT_SUPERVISOR: OPS.filter(
    (c) => c !== 'delivery.report.view' && c !== 'delivery.settlement.manage',
  ),
  CASHIER: [
    'delivery.order.view',
    'delivery.order.create',
    'delivery.order.manage',
    'delivery.dispatch.view',
    'delivery.float.issue',
    'delivery.settlement.view',
    'delivery.settlement.manage',
    'delivery.provider_order.view',
    'delivery.provider_order.manage',
  ],
  DRIVER: ['delivery.order.view', 'delivery.order.manage'],
  CFO: ALL,
  HQ_ACCOUNTANT: [
    ...VIEW_ALL,
    'delivery.statement.import',
    'delivery.recon.manage',
    'delivery.dispute.manage',
    'delivery.cycle.post',
    'delivery.tax_invoice.manage',
  ],
  ACCOUNTANT: [
    ...VIEW_ALL,
    'delivery.statement.import',
    'delivery.recon.manage',
    'delivery.dispute.manage',
    'delivery.cycle.post',
    'delivery.tax_invoice.manage',
  ],
  AUDITOR: VIEW_ALL,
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
          owner_module: 'DLV',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'DLV', is_active: true });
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
          `Delivery operations permissions for ${roleCode} were not all found`,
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
