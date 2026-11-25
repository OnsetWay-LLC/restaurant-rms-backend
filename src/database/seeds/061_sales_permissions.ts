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
 * SAL — corporate customers, credit sales, sales documents and vouchers
 * (2026-11-02). Runs after 060.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'sal.customer.view',
    'View Corporate Customers',
    'View corporate customers, contacts, credit status and holds.',
  ],
  [
    'sal.customer.create',
    'Create Corporate Customers',
    'Register a corporate customer.',
  ],
  [
    'sal.customer.update',
    'Update Corporate Customers',
    'Edit a corporate customer, its contacts and status.',
  ],
  [
    'sal.credit_limit.manage',
    'Manage Credit Limits',
    'Change the credit limit and warning threshold of a customer.',
  ],
  [
    'sal.credit_hold.override',
    'Override Credit Limit',
    'Let a sale pass above the credit limit with a recorded reason.',
  ],
  [
    'sal.invoice.view',
    'View Sales Invoices',
    'View sales invoices and the overdue list.',
  ],
  [
    'sal.invoice.create',
    'Create Sales Invoices',
    'Create and edit draft sales invoices.',
  ],
  [
    'sal.invoice.approve',
    'Approve Sales Invoices',
    'Submit and approve sales invoices.',
  ],
  [
    'sal.invoice.post',
    'Post Sales Invoices',
    'Post a sales invoice to accounting.',
  ],
  [
    'sal.invoice.cancel',
    'Cancel Sales Invoices',
    'Cancel a draft sales invoice.',
  ],
  [
    'sal.invoice.void',
    'Void Sales Invoices',
    'Void a posted sales invoice with a reversing entry.',
  ],
  [
    'sal.invoice.void_approve',
    'Approve Invoice Voids',
    'Be the second approver of a sales invoice void.',
  ],
  [
    'sal.invoice.write_off',
    'Write Off Invoices',
    'Write off the uncollectable balance of an invoice.',
  ],
  [
    'sal.collection.manage',
    'Manage Collections',
    'Log collection activities and resolve alerts.',
  ],
  [
    'sal.receipt_voucher.view',
    'View Receipt Vouchers',
    'View receipt vouchers.',
  ],
  [
    'sal.receipt_voucher.create',
    'Create Receipt Vouchers',
    'Create and edit draft receipt vouchers.',
  ],
  [
    'sal.receipt_voucher.post',
    'Post Receipt Vouchers',
    'Post a receipt voucher to accounting.',
  ],
  [
    'sal.receipt_voucher.void',
    'Void Receipt Vouchers',
    'Void a posted receipt voucher.',
  ],
  [
    'sal.receipt_voucher.void_approve',
    'Approve Receipt Voids',
    'Be the second approver of a receipt void.',
  ],
  [
    'sal.cheque.manage',
    'Manage Customer Cheques',
    'Deposit, clear, bounce and replace received cheques.',
  ],
  [
    'sal.payment_voucher.view',
    'View Payment Vouchers',
    'View payment vouchers to customers.',
  ],
  [
    'sal.payment_voucher.create',
    'Create Payment Vouchers',
    'Create draft payment vouchers (refunds, compensation).',
  ],
  [
    'sal.payment_voucher.approve',
    'Approve Payment Vouchers',
    'Approve payment vouchers above the automatic limit.',
  ],
  [
    'sal.payment_voucher.post',
    'Post Payment Vouchers',
    'Post a payment voucher to accounting.',
  ],
  [
    'sal.payment_voucher.void',
    'Void Payment Vouchers',
    'Void a posted payment voucher.',
  ],
  [
    'sal.payment_voucher.void_approve',
    'Approve Payment Voids',
    'Be the second approver of a payment void.',
  ],
  [
    'sal.voucher_type.view',
    'View Voucher Types',
    'View voucher types and numbering.',
  ],
  [
    'sal.voucher_type.configure',
    'Configure Voucher Types',
    'Create and change voucher types and their approval limits.',
  ],
  [
    'sal.contract.view',
    'View Billing Contracts',
    'View catering contract billing.',
  ],
  [
    'sal.contract.create',
    'Register Billing Contracts',
    'Register, complete and cancel contract billing.',
  ],
  ['sal.credit_note.view', 'View Credit Notes', 'View sales credit notes.'],
  [
    'sal.credit_note.create',
    'Create Credit Notes',
    'Create and cancel draft credit notes.',
  ],
  [
    'sal.credit_note.approve',
    'Approve Credit Notes',
    'Post credit notes and apply their credit.',
  ],
  [
    'sal.statement.view',
    'View Customer Statements',
    'View customer account statements.',
  ],
  [
    'sal.statement.export',
    'Export and Send Statements',
    'Export a statement or send it to the customer.',
  ],
  ['sal.aging.view', 'View AR Aging', 'View the receivables aging report.'],
  [
    'sal.payment_allocation.view',
    'View Payment Allocations',
    'View how receipts were allocated to invoices.',
  ],
  [
    'sal.payment_allocation.manage',
    'Manage Payment Allocations',
    'Allocate receipts to invoices and undo allocations.',
  ],
  [
    'sal.price_agreement.view',
    'View Price Agreements',
    'View customer price agreements.',
  ],
  [
    'sal.price_agreement.manage',
    'Manage Price Agreements',
    'Create and cancel customer price agreements.',
  ],
  [
    'sal.price_agreement.approve',
    'Approve Price Agreements',
    'Approve price agreements with a large discount.',
  ],
  ['sal.report.view', 'View Sales Reports', 'View customer sales analytics.'],
  [
    'sal.document.view',
    'View Sales Documents',
    'View quotes, sales orders and delivery notes.',
  ],
  [
    'sal.document.manage',
    'Manage Sales Documents',
    'Create and process quotes, sales orders and delivery notes.',
  ],
  ['sal.settings.view', 'View Sales Settings', 'View SAL settings.'],
  [
    'sal.settings.configure',
    'Configure Sales Settings',
    'Change SAL settings and run the daily jobs.',
  ],
  [
    'sal.alert.view',
    'View Sales Alerts',
    'View overdue, promise and billing alerts.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ACCOUNTING_ONLY = new Set([
  'sal.credit_hold.override',
  'sal.invoice.void_approve',
  'sal.receipt_voucher.void_approve',
  'sal.payment_voucher.void_approve',
  'sal.invoice.write_off',
  'sal.voucher_type.configure',
  'sal.settings.configure',
]);

const ACCOUNTANT = ALL.filter((code) => !ACCOUNTING_ONLY.has(code));

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  CFO: ALL,
  BRANCH_MANAGER: [
    'sal.customer.view',
    'sal.customer.create',
    'sal.customer.update',
    'sal.invoice.view',
    'sal.invoice.create',
    'sal.invoice.approve',
    'sal.invoice.post',
    'sal.invoice.cancel',
    'sal.collection.manage',
    'sal.receipt_voucher.view',
    'sal.receipt_voucher.create',
    'sal.receipt_voucher.post',
    'sal.cheque.manage',
    'sal.payment_voucher.view',
    'sal.payment_voucher.create',
    'sal.voucher_type.view',
    'sal.contract.view',
    'sal.credit_note.view',
    'sal.credit_note.create',
    'sal.statement.view',
    'sal.aging.view',
    'sal.payment_allocation.view',
    'sal.payment_allocation.manage',
    'sal.price_agreement.view',
    'sal.report.view',
    'sal.document.view',
    'sal.document.manage',
    'sal.alert.view',
  ],
  SHIFT_SUPERVISOR: ['sal.customer.view'],
  CASHIER: ['sal.customer.view'],
  ACCOUNTANT,
  HQ_ACCOUNTANT: ACCOUNTANT,
  AUDITOR: ALL.filter((code) => code.endsWith('.view')),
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
          owner_module: 'SAL',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'SAL', is_active: true });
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
        throw new Error(`SAL permissions for ${roleCode} were not all found`);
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
