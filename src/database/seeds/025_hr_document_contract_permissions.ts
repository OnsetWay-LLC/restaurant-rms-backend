import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * FR-HRM-002 / FR-HRM-003 — documents and contracts.
 */
const PERMISSIONS = [
  {
    code: 'hr.employee_document.view',
    name: 'View Employee Documents',
    description: 'View employee documents, files and the expiring report.',
  },
  {
    code: 'hr.employee_document.create',
    name: 'Add Employee Documents',
    description: 'Add employee documents and upload their files.',
  },
  {
    code: 'hr.employee_document.update',
    name: 'Update Employee Documents',
    description: 'Edit, replace the file of, and archive employee documents.',
  },
  {
    code: 'hr.contract.view',
    name: 'View Contracts',
    description: 'View employee contracts and the expiring report.',
  },
  {
    code: 'hr.contract.create',
    name: 'Create Contracts',
    description: 'Create employee contracts.',
  },
  {
    code: 'hr.contract.update',
    name: 'Renew / Terminate Contracts',
    description: 'Renew and terminate employee contracts.',
  },
];

const ALL = PERMISSIONS.map((permission) => permission.code);

const GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  HR_MANAGER: ALL,
  BRANCH_MANAGER: ['hr.employee_document.view', 'hr.contract.view'],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const permission of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({ ...permission, owner_module: 'HRM', is_active: true })
        .onConflict('code')
        .merge({
          name: permission.name,
          owner_module: 'HRM',
          description: permission.description,
          is_active: true,
        });
    }

    const permissionRows = await trx<IdCodeRow>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn('code', ALL);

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

      await trx('sec_role_permissions')
        .withSchema(APP_SCHEMA)
        .insert(rows)
        .onConflict(['role_id', 'permission_id'])
        .merge({ effect: 'allow' });
    }
  });
}
