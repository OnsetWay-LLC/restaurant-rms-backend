import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * RCP part B-4a — prep batch production. Kitchen manager and chef to
 * start with (decision 2026-10-12); the owner can give the permission
 * to any other role from the roles screen. They also need to read the
 * warehouses and their shelves to choose where the batch is made.
 */
const PERMISSIONS = [
  [
    'rcp.production.view',
    'View Production',
    'View prepared batches and what they consumed.',
  ],
  [
    'rcp.production.create',
    'Prepare Batches',
    'Prepare a batch of a prep recipe: ingredients leave stock and the prepared product enters stock.',
  ],
].map(([code, name, description]) => ({ code, name, description }));

const WRITE = ['rcp.production.view', 'rcp.production.create'];
const LOOKUPS = ['inv.warehouse.view'];

const GRANTS: Record<string, string[]> = {
  OWNER: WRITE,
  KITCHEN_MANAGER: [...WRITE, ...LOOKUPS],
  CHEF: [...WRITE, ...LOOKUPS],
  BRANCH_MANAGER: ['rcp.production.view'],
  ACCOUNTANT: ['rcp.production.view'],
  AUDITOR: ['rcp.production.view'],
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
