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
 * FR-HRM-001 — employee file permissions (SRS codes).
 * Granted to OWNER only by default.
 */
const PERMISSIONS = [
  {
    code: 'hr.employee.create',
    name: 'Create Employees',
    owner_module: 'HRM',
    description: 'Create employee files.',
  },
  {
    code: 'hr.employee.update',
    name: 'Update Employees',
    owner_module: 'HRM',
    description: 'Update employee files, status and attendance method.',
  },
  {
    code: 'hr.employee.view',
    name: 'View Employees',
    owner_module: 'HRM',
    description: 'View employee files.',
  },
];

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const permission of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({
          ...permission,
          is_active: true,
        })
        .onConflict('code')
        .merge({
          name: permission.name,
          owner_module: permission.owner_module,
          description: permission.description,
          is_active: true,
        });
    }

    const ownerRole = await trx<RoleRow>('sec_roles')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .where({
        code: 'OWNER',
      })
      .first();

    if (!ownerRole) {
      throw new Error('OWNER role was not found');
    }

    const permissionRows = await trx<PermissionRow>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .whereIn(
        'code',
        PERMISSIONS.map((permission) => permission.code),
      );

    if (permissionRows.length !== PERMISSIONS.length) {
      throw new Error('HR employee permissions were not all found');
    }

    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert(
        permissionRows.map((row) => ({
          role_id: ownerRole.id,
          permission_id: row.id,
          effect: 'allow',
        })),
      )
      .onConflict(['role_id', 'permission_id'])
      .merge({
        effect: 'allow',
      });
  });
}
