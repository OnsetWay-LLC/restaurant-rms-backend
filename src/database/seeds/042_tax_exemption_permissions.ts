import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * TAX part T-3 — invoice-level exemption.
 * - tax.exemption.request: mark an invoice exempt (cashier).
 * - tax.exemption.approve: approve above the branch threshold.
 * - tax.exemption.view: the exemption register.
 * The reasons list is set up with tax.config.configure.
 */
const PERMISSIONS = [
  [
    'tax.exemption.request',
    'Request Tax Exemption',
    'Mark an invoice exempt from tax with a certificate.',
  ],
  [
    'tax.exemption.approve',
    'Approve Tax Exemption',
    'Approve or reject invoice tax exemptions above the branch threshold.',
  ],
  [
    'tax.exemption.view',
    'View Tax Exemptions',
    'View the register of invoice tax exemptions and their certificates.',
  ],
].map(([code, name, description]) => ({ code, name, description }));

const GRANTS: Record<string, string[]> = {
  OWNER: [
    'tax.exemption.request',
    'tax.exemption.approve',
    'tax.exemption.view',
  ],
  BRANCH_MANAGER: [
    'tax.exemption.request',
    'tax.exemption.approve',
    'tax.exemption.view',
  ],
  ACCOUNTANT: ['tax.exemption.approve', 'tax.exemption.view'],
  AUDITOR: ['tax.exemption.view'],
  CASHIER: ['tax.exemption.request'],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const permission of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({ ...permission, owner_module: 'TAX', is_active: true })
        .onConflict('code')
        .merge({
          name: permission.name,
          owner_module: 'TAX',
          description: permission.description,
          is_active: true,
        });
    }

    const codes = [...new Set(Object.values(GRANTS).flat())];
    const permissionRows = await trx<IdCodeRow>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn('code', codes);
    const permissionByCode = new Map(
      permissionRows.map((row) => [row.code, row.id]),
    );

    const roles = await trx<IdCodeRow>('sec_roles')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn('code', Object.keys(GRANTS));

    for (const role of roles) {
      const rows = (GRANTS[role.code] ?? [])
        .filter((code) => permissionByCode.has(code))
        .map((code) => ({
          role_id: role.id,
          permission_id: permissionByCode.get(code) as string,
          effect: 'allow',
        }));

      if (rows.length === 0) continue;

      await trx('sec_role_permissions')
        .withSchema(APP_SCHEMA)
        .insert(rows)
        .onConflict(['role_id', 'permission_id'])
        .merge({ effect: 'allow' });
    }
  });
}
