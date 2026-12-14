import { problem } from './central-problem';

/*
 * Bodies sent by Central are validated by hand instead of with the global
 * ValidationPipe (which rejects unknown fields): the contract may grow new
 * optional fields, and a new field must never break provisioning.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface ProvisionRequest {
  provisioning_request_id: string;
  subscription_id: number;
  tenant_ref: string;
  owner: {
    name: string;
    email: string;
    phone: string | null;
    locale: string | null;
  };
  business: {
    name: string;
    address: string | null;
    currency: string | null;
  };
  license: string;
}

export interface LimitChangeBody {
  limits: { users: number; branches: number; warehouses: number };
  keep: Partial<Record<'users' | 'branches' | 'warehouses', string[]>> | null;
  order_id: number | null;
}

export interface NoticeBody {
  event: string;
  title: string;
  message: string;
  path: string | null;
  data: Record<string, unknown> | null;
}

class Collector {
  readonly errors: Record<string, string[]> = {};

  add(field: string, reason: string): void {
    (this.errors[field] ??= []).push(reason);
  }

  done(): void {
    if (Object.keys(this.errors).length > 0) {
      throw problem(422, 'validation_failed', 'Invalid request.', this.errors);
    }
  }
}

function rec(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(
  c: Collector,
  field: string,
  value: unknown,
  max: number,
  required = true,
): string | null {
  if (value === undefined || value === null || value === '') {
    if (required) c.add(field, 'is required');

    return null;
  }

  if (typeof value !== 'string' || value.length > max) {
    c.add(field, `must be a string up to ${max} characters`);

    return null;
  }

  return value;
}

export function parseTenantRef(value: string): string {
  if (!UUID.test(value)) {
    throw problem(422, 'validation_failed', 'tenantRef must be a uuid.', {
      tenantRef: ['must be a uuid'],
    });
  }

  return value.toLowerCase();
}

export function parseProvision(raw: unknown): ProvisionRequest {
  const body = rec(raw);
  const owner = rec(body.owner);
  const business = rec(body.business);
  const c = new Collector();

  const requestId = str(
    c,
    'provisioning_request_id',
    body.provisioning_request_id,
    36,
  );
  const tenantRef = str(c, 'tenant_ref', body.tenant_ref, 36);
  const license = str(c, 'license', body.license, 20000);
  const subscriptionId = body.subscription_id;

  if (requestId && !UUID.test(requestId))
    c.add('provisioning_request_id', 'must be a uuid');
  if (tenantRef && !UUID.test(tenantRef)) c.add('tenant_ref', 'must be a uuid');

  if (typeof subscriptionId !== 'number' || !Number.isInteger(subscriptionId)) {
    c.add('subscription_id', 'must be an integer');
  }

  const name = str(c, 'owner.name', owner.name, 150);
  const email = str(c, 'owner.email', owner.email, 190);

  if (email && !EMAIL.test(email)) c.add('owner.email', 'must be an e-mail');

  const businessName = str(c, 'business.name', business.name, 190);
  const currency = str(c, 'business.currency', business.currency, 3, false);

  if (currency && currency.length !== 3)
    c.add('business.currency', 'must be 3 letters');

  c.done();

  return {
    provisioning_request_id: (requestId as string).toLowerCase(),
    subscription_id: subscriptionId as number,
    tenant_ref: (tenantRef as string).toLowerCase(),
    owner: {
      name: name as string,
      email: email as string,
      phone: str(c, 'owner.phone', owner.phone, 30, false),
      locale: str(c, 'owner.locale', owner.locale, 20, false),
    },
    business: {
      name: businessName as string,
      address: str(c, 'business.address', business.address, 2000, false),
      currency,
    },
    license: license as string,
  };
}

export function parseLimitChange(raw: unknown): LimitChangeBody {
  const body = rec(raw);
  const limits = rec(body.limits);
  const c = new Collector();
  const out = { users: 0, branches: 0, warehouses: 0 };

  for (const key of ['users', 'branches', 'warehouses'] as const) {
    const v = limits[key];

    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
      c.add(`limits.${key}`, 'must be an integer >= 0');
    } else {
      out[key] = v;
    }
  }

  let keep: LimitChangeBody['keep'] = null;

  if (body.keep !== undefined && body.keep !== null) {
    const k = rec(body.keep);

    keep = {};

    for (const key of ['users', 'branches', 'warehouses'] as const) {
      const list = k[key];

      if (list === undefined || list === null) continue;

      if (!Array.isArray(list)) {
        c.add(`keep.${key}`, 'must be an array');
        continue;
      }

      keep[key] = list.map((id) =>
        typeof id === 'string' || typeof id === 'number' ? String(id) : '',
      );
    }
  }

  const orderId = body.order_id;

  c.done();

  return {
    limits: out,
    keep,
    order_id: typeof orderId === 'number' ? orderId : null,
  };
}

export function parseNotice(raw: unknown): NoticeBody {
  const body = rec(raw);
  const c = new Collector();
  const event = str(c, 'event', body.event, 80);
  const title = str(c, 'title', body.title, 150);
  const message = str(c, 'message', body.message, 1000);

  if (event && !/^[a-z0-9_.]+$/.test(event)) c.add('event', 'invalid format');

  const path = str(c, 'path', body.path, 200, false);

  c.done();

  return {
    event: event as string,
    title: title as string,
    message: message as string,
    path,
    data:
      body.data && typeof body.data === 'object' && !Array.isArray(body.data)
        ? (body.data as Record<string, unknown>)
        : null,
  };
}
