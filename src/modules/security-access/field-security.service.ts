import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { DatabaseService } from '../../database/database.service';

import { FIELD_CATALOG, catalogField } from './field-catalog';
import type { CatalogResource } from './field-catalog';

const APP = 'app';
const CACHE_TTL_MS = 30000;

export type FieldAccess = 'hidden' | 'masked' | 'read_only';

const RANK: Record<FieldAccess, number> = {
  read_only: 1,
  masked: 2,
  hidden: 3,
};

export interface FieldResource {
  code: string;
  title: string;
  /* route prefixes (normalised, without /api/v1) whose responses and bodies are covered */
  routes: string[];
}

/*
 * Resources that field level security can protect (FR-SEC-024). A rule
 * names a resource, a JSON key and a role; the key is matched at any depth
 * of the response of the covered routes.
 */
export const FIELD_RESOURCES: FieldResource[] = [
  { code: 'hr.employee', title: 'HR employees', routes: ['/hr/employees'] },
  {
    code: 'hr.payroll',
    title: 'Payroll runs and lines',
    routes: ['/hr/payroll-runs'],
  },
  { code: 'crm.customer', title: 'CRM customers', routes: ['/customers'] },
  { code: 'inv.item', title: 'Inventory items', routes: ['/inventory/items'] },
  {
    code: 'pur.supplier',
    title: 'Suppliers',
    routes: ['/purchasing/suppliers'],
  },
  {
    code: 'acc.account',
    title: 'Chart of accounts',
    routes: ['/accounting/accounts'],
  },
  { code: 'pos.order', title: 'POS orders', routes: ['/pos/orders'] },
  { code: 'sec.user', title: 'Security users', routes: ['/security/users'] },
];

export interface FieldPermissionRow {
  id: string;
  resource: string;
  field_name: string;
  role_id: string;
  role_code?: string;
  access: FieldAccess;
  note: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date | null;
  /* false: the field name is not in the catalog (an old or misspelled rule) */
  field_known?: boolean;
}

export interface FieldRule {
  resource: string;
  field_name: string;
  role_id: string;
  access: FieldAccess;
}

export interface FieldPermissionInput {
  resource: string;
  field_name: string;
  role_id: string;
  access: FieldAccess;
  note?: string;
}

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const proto = Object.getPrototypeOf(value) as unknown;

  return proto === Object.prototype || proto === null;
}

export function maskValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.length > 6 ? `****${value.slice(-2)}` : '****';
  }

  if (value === null || value === undefined) {
    return value;
  }

  return '****';
}

@Injectable()
export class FieldSecurityService {
  private cache: { at: number; rules: FieldRule[] } | null = null;

  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* the resources with the protectable fields of each (field-catalog.ts) */
  resources(): (FieldResource & CatalogResource)[] {
    return FIELD_RESOURCES.map((resource) => {
      const catalog = FIELD_CATALOG.find(
        (entry) => entry.resource === resource.code,
      );

      return {
        ...resource,
        resource: resource.code,
        label_ar: catalog?.label_ar ?? resource.title,
        label_en: catalog?.label_en ?? resource.title,
        fields: catalog?.fields ?? [],
      };
    });
  }

  private assertField(
    resource: string,
    fieldName: string,
    access: FieldAccess | undefined,
  ): void {
    const field = catalogField(resource, fieldName);

    if (!field) {
      throw new UnprocessableEntityException({
        code: 'FIELD_NAME_UNKNOWN',
        message: `'${fieldName}' is not a protectable field of '${resource}'. See GET /security/field-permissions/resources.`,
        resource,
        field_name: fieldName,
      });
    }

    if (access === 'masked' && !field.maskable) {
      throw new UnprocessableEntityException({
        code: 'FIELD_NOT_MASKABLE',
        message: `'${fieldName}' cannot be masked (it is a ${field.type}). Use hidden or read_only.`,
        resource,
        field_name: fieldName,
      });
    }
  }

  resourceForPath(path: string): FieldResource | undefined {
    return FIELD_RESOURCES.find((resource) =>
      resource.routes.some(
        (route) => path === route || path.startsWith(`${route}/`),
      ),
    );
  }

  /* ------------------------------ CRUD ------------------------------- */

  async list(filter: {
    resource?: string;
    role_id?: string;
  }): Promise<FieldPermissionRow[]> {
    const q = this.db()('sec_field_permissions as f')
      .withSchema(APP)
      .join('sec_roles as r', 'r.id', 'f.role_id')
      .select<FieldPermissionRow[]>('f.*', 'r.code as role_code')
      .orderBy([{ column: 'f.resource' }, { column: 'f.field_name' }]);

    if (filter.resource) void q.where('f.resource', filter.resource);
    if (filter.role_id) void q.where('f.role_id', filter.role_id);

    const rows = await q;

    return rows.map((row) => ({
      ...row,
      field_known: catalogField(row.resource, row.field_name) !== undefined,
    }));
  }

  async create(
    input: FieldPermissionInput,
    userId: string,
  ): Promise<FieldPermissionRow> {
    this.assertResource(input.resource);
    this.assertField(input.resource, input.field_name, input.access);
    await this.assertRole(input.role_id);

    try {
      const [row] = await this.db()('sec_field_permissions')
        .withSchema(APP)
        .insert({
          resource: input.resource,
          field_name: input.field_name,
          role_id: input.role_id,
          access: input.access,
          note: input.note ?? null,
          created_by: userId,
        })
        .returning<FieldPermissionRow[]>('*');

      this.cache = null;

      return row;
    } catch (error) {
      if ((error as { code?: unknown }).code === '23505') {
        throw new ConflictException({
          code: 'FIELD_PERMISSION_EXISTS',
          message: 'A rule for this resource, field and role already exists.',
        });
      }

      throw error;
    }
  }

  async update(
    id: string,
    patch: { access?: FieldAccess; note?: string },
  ): Promise<FieldPermissionRow> {
    if (patch.access === 'masked') {
      const current = await this.db()('sec_field_permissions')
        .withSchema(APP)
        .where({ id })
        .select<{ resource: string; field_name: string }[]>(
          'resource',
          'field_name',
        )
        .first();

      /* an old rule with an unknown name stays editable; a known field must be maskable */
      if (current && catalogField(current.resource, current.field_name)) {
        this.assertField(current.resource, current.field_name, 'masked');
      }
    }

    const update: Record<string, unknown> = { updated_at: new Date() };

    if (patch.access !== undefined) update.access = patch.access;
    if (patch.note !== undefined) update.note = patch.note;

    const [row] = await this.db()('sec_field_permissions')
      .withSchema(APP)
      .where({ id })
      .update(update)
      .returning<FieldPermissionRow[]>('*');

    if (!row) {
      throw this.notFound();
    }

    this.cache = null;

    return row;
  }

  async remove(id: string): Promise<{ deleted: true }> {
    const count = await this.db()('sec_field_permissions')
      .withSchema(APP)
      .where({ id })
      .delete();

    if (count === 0) {
      throw this.notFound();
    }

    this.cache = null;

    return { deleted: true };
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'FIELD_PERMISSION_NOT_FOUND',
      message: 'Field permission rule was not found.',
    });
  }

  private assertResource(code: string): void {
    if (!FIELD_RESOURCES.some((resource) => resource.code === code)) {
      throw new UnprocessableEntityException({
        code: 'FIELD_RESOURCE_UNKNOWN',
        message: `Unknown resource '${code}'. See GET /security/field-permissions/resources.`,
      });
    }
  }

  private async assertRole(roleId: string): Promise<void> {
    const role = await this.db()('sec_roles')
      .withSchema(APP)
      .where({ id: roleId })
      .select<{ id: string; code: string }[]>('id', 'code')
      .first();

    if (!role) {
      throw new NotFoundException({
        code: 'ROLE_NOT_FOUND',
        message: 'Role was not found.',
      });
    }

    if (role.code === 'OWNER') {
      throw new UnprocessableEntityException({
        code: 'FIELD_RULE_OWNER_EXEMPT',
        message: 'The OWNER role is exempt from field level security.',
      });
    }
  }

  /* ---------------------------- enforcement -------------------------- */

  private async allRules(): Promise<FieldRule[]> {
    const now = Date.now();

    if (this.cache && now - this.cache.at < CACHE_TTL_MS) {
      return this.cache.rules;
    }

    const rules = await this.db()('sec_field_permissions')
      .withSchema(APP)
      .select<FieldRule[]>('resource', 'field_name', 'role_id', 'access');

    this.cache = { at: now, rules };

    return rules;
  }

  /* most restrictive access per field for the user's roles */
  async effectiveFor(
    resource: string,
    roleIds: string[],
  ): Promise<Map<string, FieldAccess>> {
    const out = new Map<string, FieldAccess>();

    if (roleIds.length === 0) {
      return out;
    }

    for (const rule of await this.allRules()) {
      if (rule.resource !== resource || !roleIds.includes(rule.role_id)) {
        continue;
      }

      const current = out.get(rule.field_name);

      if (!current || RANK[rule.access] > RANK[current]) {
        out.set(rule.field_name, rule.access);
      }
    }

    return out;
  }

  /* hide or mask fields anywhere in a JSON response */
  apply(value: unknown, fields: Map<string, FieldAccess>, depth = 0): unknown {
    if (depth > 12) {
      return value;
    }

    if (Array.isArray(value)) {
      return value.map((entry: unknown) =>
        this.apply(entry, fields, depth + 1),
      );
    }

    if (!isPlain(value)) {
      return value;
    }

    const out: Record<string, unknown> = {};

    for (const [key, entry] of Object.entries(value)) {
      const access = fields.get(key);

      if (access === 'hidden') {
        continue;
      }

      out[key] =
        access === 'masked'
          ? maskValue(entry)
          : this.apply(entry, fields, depth + 1);
    }

    return out;
  }

  /* fields of a request body that the user may not write */
  blockedWrites(
    body: unknown,
    fields: Map<string, FieldAccess>,
    depth = 0,
  ): string[] {
    const blocked: string[] = [];

    if (depth > 6) {
      return blocked;
    }

    if (Array.isArray(body)) {
      for (const entry of body) {
        blocked.push(...this.blockedWrites(entry, fields, depth + 1));
      }

      return [...new Set(blocked)];
    }

    if (!isPlain(body)) {
      return blocked;
    }

    for (const [key, entry] of Object.entries(body)) {
      if (fields.has(key)) {
        blocked.push(key);
      } else {
        blocked.push(...this.blockedWrites(entry, fields, depth + 1));
      }
    }

    return [...new Set(blocked)];
  }
}
