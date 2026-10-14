import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * TAX part T-2 — tax engine.
 * - tax.compute.preview: run POST /tax/compute from the screens (the
 *   POS calls the engine inside the backend later).
 * - tax.calculation_log.view: read the tax calculation log (auditor).
 */
const PERMISSIONS = [
  [
    'tax.compute.preview',
    'Preview Tax Calculation',
    'Calculate the tax of an order from the screens (preview).',
  ],
  [
    'tax.calculation_log.view',
    'View Tax Calculation Log',
    'Read the append-only log of every tax calculation.',
  ],
].map(([code, name, description]) => ({ code, name, description }));

const GRANTS: Record<string, string[]> = {
  OWNER: ['tax.compute.preview', 'tax.calculation_log.view'],
  ACCOUNTANT: ['tax.compute.preview', 'tax.calculation_log.view'],
  AUDITOR: ['tax.calculation_log.view'],
  BRANCH_MANAGER: ['tax.compute.preview'],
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
