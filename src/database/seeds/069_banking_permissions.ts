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
 * W1_BANKING (2026-11-04) - BNK (bank accounts, deposits, statements,
 * reconciliation) and CHQ (issued cheques). Runs after 068.
 */
const PERMISSIONS: [string, string, string, 'BNK' | 'CHQ'][] = [
  [
    'bnk.bank_account.view',
    'View Bank Accounts',
    'View bank accounts and payment gateway mappings.',
    'BNK',
  ],
  [
    'bnk.bank_account.configure',
    'Configure Bank Accounts',
    'Create, edit and deactivate bank accounts and map payment gateways.',
    'BNK',
  ],
  [
    'bnk.deposit.view',
    'View Cash Deposits',
    'View cash deposits to the bank.',
    'BNK',
  ],
  [
    'bnk.deposit.create',
    'Create Cash Deposits',
    'Record a cash deposit from cash sessions or the treasury (draft).',
    'BNK',
  ],
  [
    'bnk.deposit.approve',
    'Approve Cash Deposits',
    'Approve a cash deposit and post its journal entry.',
    'BNK',
  ],
  [
    'bnk.deposit.void',
    'Request Deposit Void',
    'Request the void of a posted cash deposit (needs a second approval).',
    'BNK',
  ],
  [
    'bnk.deposit.void_approve',
    'Approve Deposit Void',
    'Approve the void of a posted cash deposit (reverses its entry).',
    'BNK',
  ],
  [
    'bnk.statement_import.view',
    'View Statement Imports',
    'View imported bank statements and their lines.',
    'BNK',
  ],
  [
    'bnk.statement_import.create',
    'Import Bank Statements',
    'Import a bank statement (CSV / MT940) and void an import.',
    'BNK',
  ],
  [
    'bnk.reconciliation.view',
    'View Reconciliation Matches',
    'View reconciliation matches and candidates.',
    'BNK',
  ],
  [
    'bnk.reconciliation.create',
    'Run Reconciliation Matching',
    'Run auto-matching, match and unmatch statement lines.',
    'BNK',
  ],
  [
    'bnk.reconciliation.approve',
    'Confirm Reconciliation Matches',
    'Confirm a fuzzy match below the confidence threshold.',
    'BNK',
  ],
  [
    'bnk.unmatched_item.view',
    'View Unmatched Items',
    'View unmatched bank statement items.',
    'BNK',
  ],
  [
    'bnk.unmatched_item.update',
    'Classify Unmatched Items',
    'Classify unmatched statement lines and request their journal entry.',
    'BNK',
  ],
  [
    'bnk.unmatched_item.approve',
    'Approve Unmatched Item Posting',
    'Approve and post the journal entry of an unmatched item (fees, interest).',
    'BNK',
  ],
  [
    'bnk.reconciliation_report.view',
    'View Reconciliation Reports',
    'View bank reconciliation reports.',
    'BNK',
  ],
  [
    'bnk.reconciliation_report.export',
    'Generate Reconciliation Reports',
    'Generate a bank reconciliation report.',
    'BNK',
  ],
  [
    'bnk.reconciliation_report.approve',
    'Approve Reconciliation Reports',
    'Approve a reconciliation report and lock its range.',
    'BNK',
  ],
  [
    'bnk.reconciliation_report.reopen',
    'Reopen Reconciliation',
    'Reopen an approved reconciliation (unlocks its range, reason required).',
    'BNK',
  ],
  [
    'chq.cheque-book.view',
    'View Cheque Books',
    'View cheque books and their number series.',
    'CHQ',
  ],
  [
    'chq.cheque-book.create',
    'Create Cheque Books',
    'Register a cheque book with its number series.',
    'CHQ',
  ],
  [
    'chq.cheque-book.cancel',
    'Cancel Cheque Books',
    'Cancel a lost or damaged cheque book.',
    'CHQ',
  ],
  [
    'chq.check.view',
    'View Issued Cheques',
    'View cheques issued to suppliers.',
    'CHQ',
  ],
  [
    'chq.check.create',
    'Issue Cheques',
    'Issue a cheque to a supplier against a supplier payment.',
    'CHQ',
  ],
  [
    'chq.check.clear',
    'Clear Cheques',
    'Record the clearance of an issued cheque.',
    'CHQ',
  ],
  [
    'chq.check.cancel',
    'Cancel Cheques',
    'Cancel an issued cheque that was not cashed.',
    'CHQ',
  ],
  [
    'chq.check.stop-payment',
    'Stop Cheque Payment',
    'Register a stop payment on an issued cheque.',
    'CHQ',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const VIEWS = ALL.filter((code) => code.endsWith('.view'));

const ACCOUNTANT = [
  ...VIEWS,
  'bnk.deposit.create',
  'bnk.statement_import.create',
  'bnk.reconciliation.create',
  'bnk.unmatched_item.update',
  'bnk.reconciliation_report.export',
  'chq.cheque-book.create',
  'chq.check.create',
  'chq.check.clear',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  CFO: ALL,
  ACCOUNTANT: ACCOUNTANT,
  HQ_ACCOUNTANT: ACCOUNTANT,
  BRANCH_MANAGER: [
    'bnk.bank_account.view',
    'bnk.deposit.view',
    'bnk.deposit.create',
  ],
  AUDITOR: VIEWS,
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const [code, name, description, owner] of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({
          code,
          name,
          description,
          owner_module: owner,
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: owner, is_active: true });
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
          `Banking permissions for ${roleCode} were not all found`,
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
