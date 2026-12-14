import { problem } from './central-problem';

/* Payload of a license (docs/central-activation/license.schema.json, v1). */
export interface LicensePayload {
  schema_version: 1;
  license_id: string;
  version: number;
  iss: string;
  aud: string;
  iat: string;
  kid: string;
  product: { code: string };
  tenant: { ref: string; code: string | null };
  subscription: {
    id: number;
    plan: { id: number; name: string };
    billing_period: 'monthly' | 'quarterly' | 'yearly';
    starts_at: string;
    expires_at: string;
  };
  status: 'active' | 'suspended' | 'cancelled';
  limits: { users: number; branches: number; warehouses: number };
  entitlements: { modules: string[]; activities: string[] };
  connectivity: {
    refresh_interval_minutes: number;
    offline_grace_hours: number;
  };
  expiry_policy: { grace_days: number; after_grace: 'read_only' };
  enforcement: { mode: 'enforce' | 'observe'; enforce_from: string | null };
}

export interface StoredLicense {
  license_id: string;
  tenant_ref: string;
  version: number;
  kid: string;
  token: string;
  payload: LicensePayload;
  received_at: Date;
  is_current: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(detail: string): never {
  throw problem(422, 'license_invalid', detail);
}

function rec(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail(`${name} must be an object.`);
  }

  return value as Record<string, unknown>;
}

function text(value: unknown, name: string, max = 200): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    return fail(`${name} must be a non-empty string.`);
  }

  return value;
}

function uuid(value: unknown, name: string): string {
  const v = text(value, name, 36);

  return UUID.test(v) ? v.toLowerCase() : fail(`${name} must be a uuid.`);
}

function int(value: unknown, name: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    return fail(`${name} must be an integer >= ${min}.`);
  }

  return value;
}

function date(value: unknown, name: string): string {
  const v = text(value, name, 40);

  return Number.isNaN(Date.parse(v)) ? fail(`${name} must be a date.`) : v;
}

function oneOf<T extends string>(
  value: unknown,
  name: string,
  allowed: readonly T[],
): T {
  const found = allowed.find((a) => a === value);

  return found ?? fail(`${name} must be one of: ${allowed.join(', ')}.`);
}

function strings(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) return fail(`${name} must be an array.`);

  return (value as unknown[]).map((v, i) => text(v, `${name}[${i}]`, 60));
}

/*
 * Validates a signed license payload against the v1 schema and against THIS
 * product and tenant. Unknown extra keys are ignored (forward compatible).
 */
export function parseLicensePayload(
  raw: Record<string, unknown>,
  expected: { productCode: string; tenantRef: string },
): LicensePayload {
  if (raw.schema_version !== 1) fail('schema_version must be 1.');
  if (raw.iss !== 'onsetway-activation')
    fail('iss is not onsetway-activation.');

  const aud = text(raw.aud, 'aud', 30);
  const product = rec(raw.product, 'product');
  const tenant = rec(raw.tenant, 'tenant');
  const subscription = rec(raw.subscription, 'subscription');
  const plan = rec(subscription.plan, 'subscription.plan');
  const limits = rec(raw.limits, 'limits');
  const entitlements = rec(raw.entitlements, 'entitlements');
  const connectivity = rec(raw.connectivity, 'connectivity');
  const expiry = rec(raw.expiry_policy, 'expiry_policy');
  const enforcement = rec(raw.enforcement, 'enforcement');

  if (aud !== expected.productCode || product.code !== expected.productCode) {
    return fail('License is for another product.');
  }

  const tenantRef = uuid(tenant.ref, 'tenant.ref');

  if (tenantRef !== expected.tenantRef) {
    return fail('License is for another tenant.');
  }

  const startsAt = date(subscription.starts_at, 'subscription.starts_at');
  const expiresAt = date(subscription.expires_at, 'subscription.expires_at');

  if (Date.parse(expiresAt) <= Date.parse(startsAt)) {
    fail('subscription.expires_at must be after starts_at.');
  }

  const enforceFrom = enforcement.enforce_from;

  return {
    schema_version: 1,
    license_id: uuid(raw.license_id, 'license_id'),
    version: int(raw.version, 'version', 1),
    iss: 'onsetway-activation',
    aud,
    iat: date(raw.iat, 'iat'),
    kid: text(raw.kid, 'kid', 64),
    product: { code: expected.productCode },
    tenant: {
      ref: tenantRef,
      /* absent in v1: issued before the product picks the code */
      code:
        tenant.code === undefined || tenant.code === null
          ? null
          : text(tenant.code, 'tenant.code', 30),
    },
    subscription: {
      id: int(subscription.id, 'subscription.id', 1),
      plan: {
        id: int(plan.id, 'subscription.plan.id', 0),
        name: text(plan.name, 'subscription.plan.name', 100),
      },
      billing_period: oneOf(
        subscription.billing_period,
        'subscription.billing_period',
        ['monthly', 'quarterly', 'yearly'] as const,
      ),
      starts_at: startsAt,
      expires_at: expiresAt,
    },
    status: oneOf(raw.status, 'status', [
      'active',
      'suspended',
      'cancelled',
    ] as const),
    limits: {
      users: int(limits.users, 'limits.users', 0),
      branches: int(limits.branches, 'limits.branches', 0),
      warehouses: int(limits.warehouses, 'limits.warehouses', 0),
    },
    entitlements: {
      modules: strings(entitlements.modules, 'entitlements.modules'),
      activities: strings(entitlements.activities, 'entitlements.activities'),
    },
    connectivity: {
      refresh_interval_minutes: int(
        connectivity.refresh_interval_minutes,
        'connectivity.refresh_interval_minutes',
        15,
      ),
      offline_grace_hours: int(
        connectivity.offline_grace_hours,
        'connectivity.offline_grace_hours',
        0,
      ),
    },
    expiry_policy: {
      grace_days: int(expiry.grace_days, 'expiry_policy.grace_days', 0),
      after_grace: oneOf(expiry.after_grace, 'expiry_policy.after_grace', [
        'read_only',
      ] as const),
    },
    enforcement: {
      mode: oneOf(enforcement.mode, 'enforcement.mode', [
        'enforce',
        'observe',
      ] as const),
      enforce_from:
        enforceFrom === undefined || enforceFrom === null
          ? null
          : date(enforceFrom, 'enforcement.enforce_from'),
    },
  };
}
