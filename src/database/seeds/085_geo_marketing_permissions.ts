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
 * N2_GEO_MKT (2026-11-09). Runs after 084. The public geo endpoints (consent,
 * geofence ping, wallet pass, opt-out) have no permission. Staff permissions:
 *  - marketing.geo.view: settings, fences, offers, consent texts, reports (no personal data)
 *  - marketing.geo.manage: change settings, fences, offers, consent texts, wallet configuration
 *  - marketing.geo.subscribers: see subscribers (masked phone), withdraw or erase one
 * Messaging providers (Twilio / Meta) reuse marketing.provider.manage.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'marketing.geo.view',
    'View Geo Marketing',
    'View geo-proximity settings, fences, offers, consent texts and the geo report.',
  ],
  [
    'marketing.geo.manage',
    'Manage Geo Marketing',
    'Change geo-proximity settings, branch fences, offers, consent texts and wallet pass configuration.',
  ],
  [
    'marketing.geo.subscribers',
    'Manage Geo Subscribers',
    'See geo-marketing subscribers, withdraw their consent or erase their data.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: ['marketing.geo.view', 'marketing.geo.subscribers'],
  SHIFT_SUPERVISOR: ['marketing.geo.view'],
  ACCOUNTANT: ['marketing.geo.view'],
  HQ_ACCOUNTANT: ['marketing.geo.view'],
  CFO: ['marketing.geo.view'],
  AUDITOR: ['marketing.geo.view'],
};

export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    for (const [code, name, description] of PERMISSIONS) {
      await trx('sec_permissions')
        .withSchema(APP_SCHEMA)
        .insert({
          code,
          name,
          description,
          owner_module: 'MKT',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'MKT', is_active: true });
    }

    for (const [roleCode, permissionCodes] of Object.entries(ROLE_GRANTS)) {
      const role = await trx<RoleRow>('sec_roles')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .where({ code: roleCode })
        .first();

      if (!role) {
        throw new Error(`${roleCode} role was not found`);
      }

      const codes = [...new Set(permissionCodes)];
      const rows = await trx<PermissionRow>('sec_permissions')
        .withSchema(APP_SCHEMA)
        .select('id', 'code')
        .whereIn('code', codes);

      if (rows.length !== codes.length) {
        throw new Error(
          `Geo marketing permissions for ${roleCode} were not all found`,
        );
      }

      await trx('sec_role_permissions')
        .withSchema(APP_SCHEMA)
        .insert(
          rows.map((row) => ({
            role_id: role.id,
            permission_id: row.id,
            effect: 'allow',
          })),
        )
        .onConflict(['role_id', 'permission_id'])
        .merge({ effect: 'allow' });
    }
  });
}
