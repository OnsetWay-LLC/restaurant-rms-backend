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
 * PUR (2026-10-28) — permissions added by the SRS completion (order
 * revisions, QC, over-receipt approval, unlinked returns, debit notes,
 * landed cost, supplier statements). Runs after 045.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'pur.order.revise',
    'Revise Purchase Orders',
    'Create a revision (-R1) of an approved or sent purchase order.',
  ],
  [
    'pur.receipt.qc',
    'Inspect Goods Receipts',
    'Record the quality inspection of a goods receipt and its reject reasons.',
  ],
  [
    'pur.receipt.approve_over',
    'Approve Over-Receipt',
    'Exceptionally approve receiving more than the ordered quantity tolerance.',
  ],
  [
    'pur.return.approve',
    'Approve Unlinked Returns',
    'Approve a return that is not linked to a receipt.',
  ],
  ['pur.debitnote.view', 'View Debit Notes', 'View supplier debit notes.'],
  [
    'pur.debitnote.create',
    'Create Debit Notes',
    'Create and edit draft supplier debit notes.',
  ],
  [
    'pur.debitnote.post',
    'Post Debit Notes',
    'Post or cancel a supplier debit note.',
  ],
  ['pur.landedcost.view', 'View Landed Costs', 'View landed cost documents.'],
  [
    'pur.landedcost.create',
    'Create Landed Costs',
    'Create and edit draft landed cost documents.',
  ],
  [
    'pur.landedcost.post',
    'Post Landed Costs',
    'Post or reverse a landed cost document (revalues stock).',
  ],
  [
    'pur.statement.view',
    'View Supplier Statements',
    'View imported supplier statements and their matching.',
  ],
  [
    'pur.statement.manage',
    'Manage Supplier Statements',
    'Import supplier statements and confirm matches.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: [
    'pur.debitnote.view',
    'pur.landedcost.view',
    'pur.statement.view',
    'pur.return.approve',
    'pur.receipt.approve_over',
  ],
  PURCHASING_OFFICER: [
    'pur.order.revise',
    'pur.debitnote.view',
    'pur.debitnote.create',
    'pur.landedcost.view',
    'pur.landedcost.create',
    'pur.statement.view',
  ],
  INVENTORY_MANAGER: [
    'pur.receipt.qc',
    'pur.receipt.approve_over',
    'pur.return.approve',
    'pur.landedcost.view',
    'pur.debitnote.view',
  ],
  STOREKEEPER: ['pur.receipt.qc'],
  BRANCH_MANAGER: ['pur.receipt.qc', 'pur.return.approve'],
  ACCOUNTANT: [
    'pur.debitnote.view',
    'pur.debitnote.create',
    'pur.debitnote.post',
    'pur.landedcost.view',
    'pur.landedcost.create',
    'pur.landedcost.post',
    'pur.statement.view',
    'pur.statement.manage',
  ],
  AUDITOR: ['pur.debitnote.view', 'pur.landedcost.view', 'pur.statement.view'],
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
