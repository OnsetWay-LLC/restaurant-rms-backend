import type { Knex } from 'knex';

const APP_SCHEMA = 'app';

interface IdCodeRow {
  id: string;
  code: string;
}

/*
 * NTF part N-5 — announcements and the notification settings.
 * - ntf.announcement.create: send / list / withdraw announcements
 *   (branch managers: their branches only).
 * - ntf.settings.configure: reminder timings, retention and the
 *   scheduled jobs (owner).
 */
const PERMISSIONS = [
  [
    'ntf.announcement.create',
    'Send Announcements',
    'Send announcements to everybody, branches or roles, and withdraw them.',
  ],
  [
    'ntf.settings.configure',
    'Configure Notifications',
    'Set the reminder timings, retention and scheduled notification jobs.',
  ],
].map(([code, name, description]) => ({ code, name, description }));

const GRANTS: Record<string, string[]> = {
  OWNER: ['ntf.announcement.create', 'ntf.settings.configure'],
  HR_MANAGER: ['ntf.announcement.create'],
  BRANCH_MANAGER: ['ntf.announcement.create'],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const permission of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({ ...permission, owner_module: 'NTF', is_active: true })
        .onConflict('code')
        .merge({
          name: permission.name,
          owner_module: 'NTF',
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
