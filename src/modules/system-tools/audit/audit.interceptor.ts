import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import type { Knex } from 'knex';
import { from, Observable } from 'rxjs';
import { mergeMap, tap } from 'rxjs/operators';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';

import { AuditLogService } from './audit-log.service';
import type { AuditSeverity } from './audit-log.service';

const APP = 'app';
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type AuditRequest = Request & { auth?: AuthenticatedUserContext };

interface AuditScope {
  prefix: string;
  module: string;
}

/*
 * Wired areas (FR-AUD-004/007/008/009): every successful POST / PUT / PATCH
 * / DELETE under these prefixes writes one aud_events row. No existing
 * controller or service had to change.
 */
const AUDITED: AuditScope[] = [
  { prefix: '/security', module: 'SEC' },
  { prefix: '/accounting/accounts', module: 'ACC' },
  { prefix: '/accounting/account-mappings', module: 'ACC' },
  { prefix: '/accounting/books', module: 'ACC' },
  { prefix: '/accounting/periods', module: 'ACC' },
  { prefix: '/accounting/settings', module: 'ACC' },
  { prefix: '/accounting/fiscal-years', module: 'ACC' },
  { prefix: '/accounting/fiscal-year-closes', module: 'ACC' },
  { prefix: '/organization/exchange-rates', module: 'ACC' },
  { prefix: '/inventory/items', module: 'INV' },
  { prefix: '/inventory/warehouses', module: 'INV' },
  { prefix: '/inventory/warehouse-supply-links', module: 'INV' },
  { prefix: '/inventory/settings', module: 'INV' },
  { prefix: '/hr', module: 'HR' },
  { prefix: '/employee-advances', module: 'HR' },
  { prefix: '/pos/terminals', module: 'POS' },
  { prefix: '/pos/approvals', module: 'POS' },
  { prefix: '/pos/auth', module: 'POS' },
  { prefix: '/pos/users', module: 'POS' },
  { prefix: '/pos/discount-policy', module: 'POS' },
  { prefix: '/pos/branch-settings', module: 'POS' },
  { prefix: '/approvals', module: 'APR' },
  { prefix: '/org/departments', module: 'ORG' },
  { prefix: '/organization/restaurant', module: 'ORG' },
  { prefix: '/organization/branches', module: 'ORG' },
  { prefix: '/organization/cost-centers', module: 'ORG' },
  { prefix: '/units-of-measure', module: 'UOM' },
  { prefix: '/document-numbering', module: 'NUM' },
  { prefix: '/glue', module: 'GLU' },
  { prefix: '/notifications/announcements', module: 'NTF' },
  { prefix: '/sales', module: 'SAL' },
  { prefix: '/delivery', module: 'DLV' },
  { prefix: '/payments', module: 'PAY' },
  { prefix: '/connectors', module: 'PAY' },
  { prefix: '/marketing', module: 'MKT' },
  { prefix: '/direct', module: 'DIR' },
  { prefix: '/geo', module: 'GEO' },
  { prefix: '/map', module: 'MAP' },
];

/* external callers (provider webhooks): never audited as user actions */
const SKIPPED_PREFIXES = [
  '/payments/webhooks',
  '/delivery/webhooks',
  '/marketing/webhooks',
];

/* never audited (high volume, no information) */
const SKIPPED = new Set(['/pos/auth/pin-login']);

/* GET routes that expose sensitive data (FR-AUD-005) */
const SENSITIVE_READS: { pattern: string; module: string }[] = [
  { pattern: '/hr/employees/:p', module: 'HR' },
  { pattern: '/hr/employees/:p/end-of-service', module: 'HR' },
  { pattern: '/hr/payroll-runs/:p/lines', module: 'HR' },
  { pattern: '/customers/:p', module: 'CRM' },
  { pattern: '/purchasing/suppliers/:p', module: 'PUR' },
];

/* entity routes whose row is read before and after the change */
const TABLES: Record<string, string> = {
  '/security/roles/:p': 'sec_roles',
  '/security/users/:p': 'sec_users',
  '/inventory/items/:p': 'inv_items',
  '/inventory/warehouses/:p': 'warehouses',
  '/accounting/accounts/:p': 'acc_accounts',
  '/accounting/books/:p': 'acc_books',
  '/organization/exchange-rates/:p': 'org_exchange_rates',
  '/pos/terminals/:p': 'pos_terminals',
  '/hr/employees/:p': 'hr_employees',
  '/hr/positions/:p': 'hr_positions',
  '/org/departments/:p': 'org_departments',
  '/organization/branches/:p': 'branches',
};

interface Match {
  module: string;
  path: string;
  method: string;
  read: boolean;
}

interface Snapshot {
  before: unknown;
  id: string | null;
}

function normalizePath(req: Request): string | null {
  const route = (req as unknown as { route?: { path?: unknown } }).route;
  const raw = route?.path;

  if (typeof raw !== 'string') {
    return null;
  }

  return raw
    .replace(/^\/api\/v\d+/, '')
    .replace(/\/:[A-Za-z0-9_]+/g, '/:p')
    .replace(/\/+$/, '');
}

function startsWithPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function verbOf(method: string): string {
  if (method === 'POST') return 'create';
  if (method === 'DELETE') return 'delete';

  return 'update';
}

/* "/security/users/:p/roles" + POST -> "security.users.roles.create" */
function actionOf(path: string, method: string): string {
  const parts = path.split('/').filter((part) => part !== '' && part !== ':p');
  const at = parts.indexOf('actions');

  if (at >= 0 && at < parts.length - 1) {
    return [...parts.slice(0, at), parts[at + 1]].join('.');
  }

  return `${parts.join('.')}.${verbOf(method)}`;
}

function entityTypeOf(path: string): string {
  const parts = path.split('/').filter((part) => part !== '');
  const firstParam = parts.indexOf(':p');
  const literal = parts.filter((part) => part !== ':p');

  if (firstParam > 0) {
    return parts[firstParam - 1];
  }

  return literal[literal.length - 1] ?? 'unknown';
}

function pickBranch(...sources: unknown[]): string | null {
  for (const source of sources) {
    const record = asRecord(source);
    const value = record?.branch_id;

    if (typeof value === 'string' && UUID_RE.test(value)) {
      return value;
    }
  }

  return null;
}

function diffList(
  before: unknown,
  after: unknown,
): { added: string[]; removed: string[] } | null {
  const toSet = (value: unknown): Set<string> | null => {
    const list = asRecord(value)?.permissions;

    if (!Array.isArray(list)) return null;

    return new Set(
      list.map((entry: unknown) => {
        const record = asRecord(entry);

        return record
          ? `${String(record.code)}:${String(record.effect)}`
          : String(entry);
      }),
    );
  };
  const a = toSet(before);
  const b = toSet(after);

  if (!a || !b) return null;

  return {
    added: [...b].filter((entry) => !a.has(entry)),
    removed: [...a].filter((entry) => !b.has(entry)),
  };
}

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AuditInterceptor.name);

  constructor(
    private readonly audit: AuditLogService,
    private readonly databaseService: DatabaseService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const req = context.switchToHttp().getRequest<AuditRequest>();
    const match = this.match(req);

    if (!match) {
      return next.handle();
    }

    if (match.read) {
      return next.handle().pipe(
        tap({
          next: () => {
            void this.logRead(req, match);
          },
        }),
      );
    }

    return from(this.snapshot(req, match.path)).pipe(
      mergeMap((snap) =>
        next.handle().pipe(
          tap({
            next: (body: unknown) => {
              void this.logWrite(req, match, snap, body);
            },
          }),
        ),
      ),
    );
  }

  private match(req: AuditRequest): Match | null {
    const path = normalizePath(req);

    /* MFA challenges carry one-time codes: never audited */
    if (
      path === null ||
      SKIPPED.has(path) ||
      startsWithPrefix(path, '/security/mfa')
    ) {
      return null;
    }

    if (SKIPPED_PREFIXES.some((prefix) => startsWithPrefix(path, prefix))) {
      return null;
    }

    const method = req.method.toUpperCase();

    if (method === 'GET') {
      const read = SENSITIVE_READS.find((entry) => entry.pattern === path);

      return read ? { module: read.module, path, method, read: true } : null;
    }

    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      return null;
    }

    const scope = AUDITED.find((entry) => startsWithPrefix(path, entry.prefix));

    return scope ? { module: scope.module, path, method, read: false } : null;
  }

  /* what the row / permission set looked like before the change */
  private async snapshot(req: AuditRequest, path: string): Promise<Snapshot> {
    const params = Object.values(req.params);
    const id = typeof params[0] === 'string' ? params[0] : null;

    if (id === null || !UUID_RE.test(id)) {
      return { before: null, id: null };
    }

    try {
      return { before: await this.load(path, id), id };
    } catch (error) {
      this.logger.warn(
        `Audit snapshot failed for ${path}: ${error instanceof Error ? error.message : String(error)}`,
      );

      return { before: null, id };
    }
  }

  private async load(path: string, id: string): Promise<unknown> {
    const db: Knex = this.databaseService.getConnection();

    if (path === '/security/roles/:p/permissions') {
      const rows = await db('sec_role_permissions as rp')
        .withSchema(APP)
        .join('sec_permissions as p', 'p.id', 'rp.permission_id')
        .where('rp.role_id', id)
        .select<{ code: string; effect: string }[]>('p.code', 'rp.effect')
        .orderBy('p.code');

      return { permissions: rows };
    }

    if (
      path === '/security/users/:p/roles' ||
      path.startsWith('/security/users/:p/roles/')
    ) {
      const rows = await db('sec_user_scope_assignments')
        .withSchema(APP)
        .where({ user_id: id })
        .select<Record<string, unknown>[]>(
          'id',
          'role_id',
          'scope_type',
          'branch_id',
          'station_id',
          'effective_from',
          'effective_to',
        );

      return { assignments: rows };
    }

    const table = TABLES[path];

    if (!table) {
      return null;
    }

    const row = await db(table)
      .withSchema(APP)
      .where({ id })
      .select<Record<string, unknown>[]>('*')
      .first();

    return row ?? null;
  }

  private async afterState(
    path: string,
    id: string | null,
    body: unknown,
  ): Promise<unknown> {
    if (id !== null && UUID_RE.test(id)) {
      try {
        const loaded = await this.load(path, id);

        if (loaded !== null) {
          return loaded;
        }
      } catch {
        /* fall back to the response body */
      }
    }

    return body ?? null;
  }

  private async logWrite(
    req: AuditRequest,
    match: Match,
    snap: Snapshot,
    body: unknown,
  ): Promise<void> {
    try {
      const response = asRecord(body);
      const data = asRecord(response?.data) ?? response;
      const responseId = data && typeof data.id === 'string' ? data.id : null;
      const entityId = snap.id ?? responseId;
      const after =
        match.method === 'DELETE'
          ? body
          : await this.afterState(match.path, entityId, body);
      const diff = diffList(snap.before, after);
      const severity: AuditSeverity =
        match.module === 'SEC' || match.method === 'DELETE'
          ? 'warning'
          : 'info';
      const user = req.auth;

      await this.audit.record({
        module: match.module,
        action: actionOf(match.path, match.method),
        entityType: entityTypeOf(match.path),
        entityId,
        actorUserId: user?.claims.sub ?? null,
        actorName: user?.user.full_name ?? null,
        branchId: pickBranch(snap.before, after, req.body, req.query),
        severity,
        source: 'http',
        before: snap.before,
        after,
        details: {
          method: match.method,
          route: match.path,
          request: req.body as unknown,
          ...(diff
            ? {
                permissions_added: diff.added,
                permissions_removed: diff.removed,
              }
            : {}),
        },
        ip: req.ip ?? null,
      });
    } catch (error) {
      this.logger.error(
        `Audit write failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async logRead(req: AuditRequest, match: Match): Promise<void> {
    try {
      const settings = await this.audit.getSettings();

      if (!settings.log_sensitive_reads) {
        return;
      }

      const params = Object.values(req.params);
      const user = req.auth;

      await this.audit.record({
        module: match.module,
        action: `${match.path
          .split('/')
          .filter((p) => p !== '' && p !== ':p')
          .join('.')}.read`,
        entityType: entityTypeOf(match.path),
        entityId: typeof params[0] === 'string' ? params[0] : null,
        actorUserId: user?.claims.sub ?? null,
        actorName: user?.user.full_name ?? null,
        source: 'http',
        details: { method: 'GET', route: match.path },
        ip: req.ip ?? null,
      });
    } catch (error) {
      this.logger.error(
        `Audit read write failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
