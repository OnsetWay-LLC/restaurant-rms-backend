import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * HR phase 0 — departments, position update, and role grants.
 * OWNER: everything. HR_MANAGER: employees, positions, departments.
 * BRANCH_MANAGER: view only.
 */
const PERMISSIONS = [
  {
    code: 'hr.position.update',
    name: 'Update Positions',
    owner_module: 'HRM',
    description: 'Rename, move in the hierarchy and deactivate positions.',
  },
  {
    code: 'org.department.view',
    name: 'View Departments',
    owner_module: 'ORG',
    description: 'View departments.',
  },
  {
    code: 'org.department.manage',
    name: 'Manage Departments',
    owner_module: 'ORG',
    description: 'Create and update departments.',
  },
];

const HR_FULL = [
  'hr.employee.create',
  'hr.employee.update',
  'hr.employee.view',
  'hr.position.create',
  'hr.position.update',
  'hr.position.view',
  'org.department.view',
  'org.department.manage',
];

const GRANTS: Record<string, string[]> = {
  OWNER: HR_FULL,
  HR_MANAGER: HR_FULL,
  BRANCH_MANAGER: [
    'hr.employee.view',
    'hr.position.view',
    'org.department.view',
  ],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const permission of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({ ...permission, is_active: true })
        .onConflict('code')
        .merge({
          name: permission.name,
          owner_module: permission.owner_module,
          description: permission.description,
          is_active: true,
        });
    }

    const codes = [...new Set(Object.values(GRANTS).flat())];

    const permissionRows = await trx<IdCodeRow>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn('code', codes);

    if (permissionRows.length !== codes.length) {
      throw new Error(
        'HR permissions were not all found (run seeds 012/013 first)',
      );
    }

    const permissionByCode = new Map(
      permissionRows.map((row) => [row.code, row.id]),
    );

    const roles = await trx<IdCodeRow>('sec_roles')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn('code', Object.keys(GRANTS));

    for (const role of roles) {
      const rows = (GRANTS[role.code] ?? []).map((code) => ({
        role_id: role.id,
        permission_id: permissionByCode.get(code) as string,
        effect: 'allow',
      }));

      if (rows.length > 0) {
        await trx('sec_role_permissions')
          .withSchema(APP_SCHEMA)
          .insert(rows)
          .onConflict(['role_id', 'permission_id'])
          .merge({ effect: 'allow' });
      }
    }
  });
}
