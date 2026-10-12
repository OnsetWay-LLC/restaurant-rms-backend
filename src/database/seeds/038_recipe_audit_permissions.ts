import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * RCP part B-4b — recipe change log (FR-RCP-010). Read only; for the
 * cost controller, branch manager and finance (SRS actors) plus the
 * kitchen manager.
 */
const PERMISSIONS = [
  [
    'rcp.recipe_audit.view',
    'View Recipe Change Log',
    'View the timeline of changes of a recipe.',
  ],
].map(([code, name, description]) => ({ code, name, description }));

const VIEW = ['rcp.recipe_audit.view'];

const GRANTS: Record<string, string[]> = {
  OWNER: VIEW,
  KITCHEN_MANAGER: VIEW,
  BRANCH_MANAGER: VIEW,
  ACCOUNTANT: VIEW,
  AUDITOR: VIEW,
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const permission of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({ ...permission, owner_module: 'RCP', is_active: true })
        .onConflict('code')
        .merge({
          name: permission.name,
          owner_module: 'RCP',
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
