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
 * D2_MAP (2026-11-05): map provider config, geocoding, driver tracking, tracking
 * links and proof of delivery. Idempotent upsert; runs after 075.
 */
const PERMISSIONS: [string, string, string][] = [
  [
    'map.geocode.use',
    'Use Map Geocoding and Routing',
    'Search addresses, reverse geocode, distance / ETA and route ordering.',
  ],
  [
    'map.address.geocode',
    'Geocode Customer Addresses',
    'Locate a text-only customer address on the map and store its coordinates.',
  ],
  [
    'map.provider.view',
    'View Map Provider Settings',
    'View provider configuration, health, quotas and map settings.',
  ],
  [
    'map.provider.manage',
    'Manage Map Provider Settings',
    'Change primary / fallback provider, quotas, cache days and tracking settings.',
  ],
  [
    'map.tracking.report',
    'Report Driver Location',
    'Send driver location pings (single and deferred batches).',
  ],
  [
    'map.tracking.view',
    'View Driver Tracking',
    'See live driver positions (SSE) and location history.',
  ],
  [
    'map.tracking_link.manage',
    'Manage Customer Tracking Links',
    'Create, update and close the public tracking link of a delivery order.',
  ],
  [
    'map.pod.view',
    'View Proof of Delivery',
    'View proof-of-delivery evidence and the branch policy.',
  ],
  [
    'map.pod.capture',
    'Capture Proof of Delivery',
    'Upload photo / signature and issue / verify the delivery OTP.',
  ],
  [
    'map.pod.manage',
    'Manage Proof-of-Delivery Policy',
    'Set the proof policy per branch.',
  ],
  [
    'map.consent.manage',
    'Manage Driver Location Consent',
    'Record and withdraw driver location-tracking consent.',
  ],
  [
    'map.retention.manage',
    'Manage Location Retention',
    'Change location retention periods and run the retention job.',
  ],
];

const ALL = PERMISSIONS.map(([code]) => code);
const OPS = [
  'map.geocode.use',
  'map.address.geocode',
  'map.provider.view',
  'map.tracking.report',
  'map.tracking.view',
  'map.tracking_link.manage',
  'map.pod.view',
  'map.pod.capture',
];

const ROLE_GRANTS: Record<string, string[]> = {
  OWNER: ALL,
  GENERAL_MANAGER: ALL,
  BRANCH_MANAGER: [...OPS, 'map.pod.manage', 'map.consent.manage'],
  SHIFT_SUPERVISOR: OPS,
  CASHIER: [
    'map.geocode.use',
    'map.address.geocode',
    'map.tracking.view',
    'map.tracking_link.manage',
    'map.pod.view',
  ],
  AUDITOR: ['map.provider.view', 'map.tracking.view', 'map.pod.view'],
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
          owner_module: 'MAP',
          is_active: true,
        })
        .onConflict('code')
        .merge({ name, description, owner_module: 'MAP', is_active: true });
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
        throw new Error(`MAP permissions for ${roleCode} were not all found`);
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
