import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * TAX part T-1 — tax setup permissions.
 * - tax.config.view: settings, groups, rates (tenant) and the rates of a
 *   branch (branch scope).
 * - tax.config.configure: head office setup (tenant scope).
 * - tax.branch_rate.configure: a branch overrides its own rate (branch
 *   scope, logged and shown to the head office).
 * Roles are only the starting point; the owner can change them.
 */
const PERMISSIONS = [
  ['tax.config.view', 'View Tax Setup', 'View tax settings, groups and rates.'],
  [
    'tax.config.configure',
    'Configure Tax Setup',
    'Head office tax setup: groups, rates, basis, price mode, service charge, branch registration.',
  ],
  [
    'tax.branch_rate.configure',
    'Override Branch Tax Rate',
    'Change the tax rate of a branch away from the head office rate.',
  ],
].map(([code, name, description]) => ({ code, name, description }));

const GRANTS: Record<string, string[]> = {
  OWNER: [
    'tax.config.view',
    'tax.config.configure',
    'tax.branch_rate.configure',
  ],
  ACCOUNTANT: ['tax.config.view'],
  AUDITOR: ['tax.config.view'],
  BRANCH_MANAGER: ['tax.config.view', 'tax.branch_rate.configure'],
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
