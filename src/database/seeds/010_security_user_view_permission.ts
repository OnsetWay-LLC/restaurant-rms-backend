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
 * FR-SEC-001 — read access to the users list and user profile.
 *
 * The SRS defines sec.user.create / sec.user.update but no read
 * permission for the UsersListScreen. sec.user.view is a project
 * adaptation following the existing *.view convention.
 *
 * Only OWNER receives it by default; the OWNER can grant it to
 * other roles through the role-permissions API.
 */
export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    const permission = {
      code: 'sec.user.view',
      name: 'View Users',
      owner_module: 'SEC',
      description: 'View the users list and user profiles.',
    };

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

    const permissionRow = await trx<PermissionRow>('sec_permissions')
      .withSchema(APP_SCHEMA)
      .select('id', 'code')
      .where({
        code: permission.code,
      })
      .first();

    if (!permissionRow) {
      throw new Error('sec.user.view permission was not found');
    }

    await trx('sec_role_permissions')
      .withSchema(APP_SCHEMA)
      .insert({
        role_id: ownerRole.id,
        permission_id: permissionRow.id,
        effect: 'allow',
      })
      .onConflict(['role_id', 'permission_id'])
      .merge({
        effect: 'allow',
      });
  });
}
