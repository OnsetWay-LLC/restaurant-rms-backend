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
 * PUR (2026-10-27) — permissions of the full purchasing module. Runs
 * after 043_system_roles (which rewrites the system role grants), so the
 * grants below survive. The `.approve` permissions are the legacy
 * fallback of the approvals engine (used while the owner has not set a
 * policy for that document type).
 */
const PERMISSIONS: [string, string, string][] = [
  ['pur.request.view', 'View Purchase Requests', 'View purchase requests.'],
  [
    'pur.request.create',
    'Create Purchase Requests',
    'Create and edit draft purchase requests; submit them.',
  ],
  [
    'pur.request.approve',
    'Approve Purchase Requests',
    'Approve or reject a purchase request (when no approval policy is set).',
  ],
  [
    'pur.request.cancel',
    'Cancel Purchase Requests',
    'Cancel a purchase request.',
  ],
  [
    'pur.rfq.view',
    'View RFQs',
    'View requests for quotation and their quotes.',
  ],
  [
    'pur.rfq.manage',
    'Manage RFQs',
    'Create RFQs, record supplier quotes and award them.',
  ],
  [
    'pur.order.view',
    'View Purchase Orders',
    'View purchase orders and their progress.',
  ],
  [
    'pur.order.create',
    'Create Purchase Orders',
    'Create and edit draft purchase orders; submit them.',
  ],
  [
    'pur.order.approve',
    'Approve Purchase Orders',
    'Approve or reject a purchase order (when no approval policy is set).',
  ],
  [
    'pur.order.send',
    'Send Purchase Orders',
    'Mark an approved purchase order as sent to the supplier.',
  ],
  [
    'pur.order.cancel',
    'Cancel Purchase Orders',
    'Cancel a purchase order that has no receipt.',
  ],
  [
    'pur.order.close',
    'Close Purchase Orders',
    'Close a partially received purchase order.',
  ],
  ['pur.receipt.view', 'View Goods Receipts', 'View goods receipts.'],
  [
    'pur.receipt.create',
    'Create Goods Receipts',
    'Create and edit draft goods receipts.',
  ],
  [
    'pur.receipt.post',
    'Post Goods Receipts',
    'Post a goods receipt (stock in + journal entry).',
  ],
  [
    'pur.receipt.reverse',
    'Reverse Goods Receipts',
    'Reverse a posted goods receipt.',
  ],
  [
    'pur.invoice.view',
    'View Supplier Invoices',
    'View supplier invoices and their match results.',
  ],
  [
    'pur.invoice.create',
    'Create Supplier Invoices',
    'Create and edit draft supplier invoices; run the match; submit.',
  ],
  [
    'pur.invoice.approve',
    'Approve Supplier Invoices',
    'Approve or reject a supplier invoice (when no approval policy is set).',
  ],
  [
    'pur.invoice.post',
    'Post Supplier Invoices',
    'Post a supplier invoice (journal entry).',
  ],
  [
    'pur.invoice.reverse',
    'Reverse Supplier Invoices',
    'Reverse a posted supplier invoice.',
  ],
  [
    'pur.invoice.override_match',
    'Override Invoice Match',
    'Release a supplier invoice blocked by the 3-way match, with a reason.',
  ],
  [
    'pur.payment.create',
    'Pay Supplier Invoices',
    'Pay supplier invoices (payment voucher allocated to invoices).',
  ],
  [
    'pur.payment.void',
    'Void Supplier Payments',
    'Void a supplier payment made from an invoice.',
  ],
  ['pur.return.view', 'View Supplier Returns', 'View returns to suppliers.'],
  [
    'pur.return.create',
    'Create Supplier Returns',
    'Create and edit draft returns to suppliers.',
  ],
  [
    'pur.return.post',
    'Post Supplier Returns',
    'Post a return to a supplier (stock out + journal entries).',
  ],
  [
    'pur.report.view',
    'View Purchasing Reports',
    'Open orders, supplier aging, price variance and purchase reports.',
  ],
  [
    'pur.settings.view',
    'View Purchasing Settings',
    'View the purchasing settings.',
  ],
  [
    'pur.settings.configure',
    'Configure Purchasing',
    'Change tolerances and purchasing rules.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);
const views = ALL.filter((code) => code.endsWith('.view'));
const pick = (...patterns: string[]): string[] =>
  ALL.filter((code) => patterns.some((pattern) => code.startsWith(pattern)));

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: [
    ...views,
    'pur.request.approve',
    'pur.order.approve',
    'pur.invoice.approve',
    'pur.report.view',
  ],
  PURCHASING_OFFICER: [
    ...views,
    ...pick('pur.request.', 'pur.rfq.'),
    'pur.order.create',
    'pur.order.send',
    'pur.order.cancel',
    'pur.order.close',
    'pur.invoice.create',
    'pur.return.create',
    'pur.report.view',
  ].filter((code) => code !== 'pur.request.approve'),
  INVENTORY_MANAGER: [
    ...views,
    'pur.request.create',
    'pur.request.approve',
    'pur.receipt.create',
    'pur.receipt.post',
    'pur.receipt.reverse',
    'pur.return.create',
    'pur.return.post',
    'pur.report.view',
  ],
  STOREKEEPER: [
    'pur.order.view',
    'pur.receipt.view',
    'pur.receipt.create',
    'pur.receipt.post',
    'pur.return.view',
    'pur.return.create',
  ],
  BRANCH_MANAGER: [
    'pur.request.view',
    'pur.request.create',
    'pur.request.approve',
    'pur.order.view',
    'pur.receipt.view',
    'pur.receipt.create',
    'pur.receipt.post',
  ],
  CFO: [
    ...views,
    'pur.order.approve',
    'pur.invoice.create',
    'pur.invoice.approve',
    'pur.invoice.post',
    'pur.invoice.reverse',
    'pur.invoice.override_match',
    'pur.payment.create',
    'pur.payment.void',
    'pur.return.post',
    'pur.report.view',
    'pur.settings.configure',
  ],
  HQ_ACCOUNTANT: [
    ...views,
    'pur.invoice.create',
    'pur.invoice.post',
    'pur.invoice.reverse',
    'pur.invoice.override_match',
    'pur.payment.create',
    'pur.payment.void',
    'pur.return.post',
    'pur.report.view',
  ],
  ACCOUNTANT: [
    'pur.order.view',
    'pur.receipt.view',
    'pur.invoice.view',
    'pur.invoice.create',
    'pur.invoice.post',
    'pur.payment.create',
    'pur.return.view',
    'pur.report.view',
  ],
  AUDITOR: [...views, 'pur.report.view'],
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
          owner_module: 'PUR',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'PUR', is_active: true });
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
        throw new Error(`PUR permissions for ${roleCode} were not all found`);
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
