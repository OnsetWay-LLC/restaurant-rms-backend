/*
 * X1: pure planning of a branch export (no database access, unit testable).
 *
 * The table list is DATA DRIVEN: it is derived from the catalog metadata
 * (columns + foreign keys) read at run time, so a new table that has a
 * branch column (or hangs under a branch table through a foreign key) is
 * exported automatically. Only the exclusion rules below are hand written.
 */

export interface ColumnMeta {
  name: string;
  udt: string;
  nullable: boolean;
  charMax: number | null;
  /* GENERATED ALWAYS (stored) or identity ALWAYS: cannot be loaded with COPY */
  generated: boolean;
  /* default nextval(...): the sequence is re-synchronised by load.sql */
  serial: boolean;
}

export interface TableMeta {
  name: string;
  columns: ColumnMeta[];
  pk: string[];
}

export interface FkMeta {
  name: string;
  child: string;
  parent: string;
  childCols: string[];
  parentCols: string[];
  /* the constraint is declared DEFERRABLE already */
  deferrable: boolean;
}

export interface SchemaMeta {
  tables: Map<string, TableMeta>;
  fks: FkMeta[];
}

/* the branch table every membership starts from */
export const BRANCH_ROOT_TABLE = 'branches';

/* tables that are never exported (secrets, sessions, job queues, bookkeeping) */
export const EXCLUDED_TABLES: readonly string[] = [
  'knex_migrations',
  'knex_migrations_lock',
  'sec_sessions',
  'sec_refresh_token_history',
  'sec_password_reset_tokens',
  'sec_email_verification_tokens',
  'sec_mfa_challenges',
  'sec_mfa_enrollments',
  'sec_login_attempts',
  'pos_pin_login_attempts',
  'prd_pin_attempts',
  'loy_pins',
  'drc_otp_codes',
  'drc_device_tokens',
  'drc_sessions',
  'drc_social_identities',
  'ntf_push_devices',
  'qr_push_subscriptions',
  'map_pod_otps',
  'mkt_geo_phone_codes',
  'pos_remote_approval_codes',
  'pos_idempotency_keys',
  'pur_idempotency_keys',
  'sal_idempotency_keys',
  'cnx_request_log',
  'dlv_webhook_events',
  'dio_export_jobs',
  'dio_import_jobs',
  'sys_backups',
  'sys_restore_requests',
  'sys_branch_exports',
  'sys_settings',
];

/* any table whose name matches is also excluded (future secret / queue tables) */
export const EXCLUDED_TABLE_PATTERNS: readonly RegExp[] = [
  /(^|_)otp_codes$/,
  /(^|_)device_tokens$/,
  /(^|_)idempotency_keys$/,
  /(^|_)refresh_token(s|_history)?$/,
  /(^|_)password_reset_tokens$/,
  /(^|_)mfa_(enrollments|challenges)$/,
];

/* text-like columns whose value is replaced by a marker (never the real secret) */
export const SECRET_COLUMN_PATTERNS: readonly RegExp[] = [
  /(^|_)(password|passwd|pwd)(_|$)/,
  /secret/,
  /(^|_)token(_hash)?s?(_|$)/,
  /api_?key/,
  /credential/,
  /(_enc|_encrypted)$/,
  /pin_hash/,
  /private_key/,
  /(^|_)otp(_|$)/,
  /signing_key/,
  /(^|_)salt$/,
];

const SECRET_COLUMN_TYPES = new Set([
  'varchar',
  'text',
  'bpchar',
  'bytea',
  'jsonb',
  'json',
]);

/* the redaction marker for NOT NULL secrets: prefix + random hex, unique per row */
export const REDACTION_PREFIX = '!R:';

/* branch-looking columns that do NOT make a row belong to a branch */
const NOT_MEMBERSHIP_BRANCH_COLUMNS = new Set([
  'default_branch_id',
  'parent_branch_id',
]);

/* membership is never carried through "who did it" columns */
const ACTOR_COLUMN =
  /(^|_)(created|updated|deleted|approved|posted|reversed|cancelled|closed|reviewed|requested|submitted|verified|locked|unlocked|rejected|decided|issued|confirmed|received)_by(_user_id)?$/;

/* parent tables that never carry membership to their children */
const NO_PROPAGATION_PARENTS = new Set([
  'sec_users',
  'sec_roles',
  'sec_permissions',
  'restaurant_profile',
]);

const BRANCH_COLUMN = /(^|_)branch_id$/;

/* business date columns, strongest first */
const DATE_COLUMNS: readonly string[] = [
  'entry_date',
  'posting_date',
  'business_date',
  'order_date',
  'voucher_date',
  'invoice_date',
  'document_date',
  'doc_date',
  'transaction_date',
  'movement_date',
  'receipt_date',
  'issue_date',
  'count_date',
  'transfer_date',
  'payment_date',
  'work_date',
  'attendance_date',
  'sheet_date',
  'occurred_at',
  'event_at',
];

const EVENT_TABLE =
  /(events?|log|logs|history|transactions?|movements?|audit|ledger|attempts|readings|pings|trails|visits)$/;

export function isExcludedTable(
  name: string,
  extra: readonly string[] = [],
): boolean {
  return (
    EXCLUDED_TABLES.includes(name) ||
    extra.includes(name) ||
    EXCLUDED_TABLE_PATTERNS.some((p) => p.test(name))
  );
}

export function isSecretColumn(column: ColumnMeta): boolean {
  return (
    SECRET_COLUMN_TYPES.has(column.udt) &&
    SECRET_COLUMN_PATTERNS.some((p) => p.test(column.name))
  );
}

/* columns that carry the branch of the row (data driven: name or foreign key to branches) */
export function branchColumns(table: TableMeta, fks: FkMeta[]): string[] {
  if (table.name === BRANCH_ROOT_TABLE) {
    return [];
  }

  const viaFk = new Set(
    fks
      .filter(
        (fk) =>
          fk.child === table.name &&
          fk.parent === BRANCH_ROOT_TABLE &&
          fk.childCols.length === 1,
      )
      .map((fk) => fk.childCols[0]),
  );

  return table.columns
    .filter((c) => !NOT_MEMBERSHIP_BRANCH_COLUMNS.has(c.name))
    .filter(
      (c) =>
        c.udt === 'uuid' && (BRANCH_COLUMN.test(c.name) || viaFk.has(c.name)),
    )
    .map((c) => c.name);
}

export function dateColumnOf(table: TableMeta): string | null {
  const names = new Set(table.columns.map((c) => c.name));

  for (const candidate of DATE_COLUMNS) {
    if (names.has(candidate)) {
      return candidate;
    }
  }

  if (EVENT_TABLE.test(table.name) && names.has('created_at')) {
    return 'created_at';
  }

  return null;
}

/* SQL fragments (no leading AND) that hide archived rows; empty when the table has no such column */
export function archivedFilters(table: TableMeta): string[] {
  const out: string[] = [];

  for (const c of table.columns) {
    if (
      (c.name === 'deleted_at' || c.name === 'archived_at') &&
      c.udt.startsWith('timestamp')
    ) {
      out.push(`${qi(c.name)} IS NULL`);
    } else if (
      (c.name === 'is_deleted' || c.name === 'is_archived') &&
      c.udt === 'bool'
    ) {
      out.push(`${qi(c.name)} IS NOT TRUE`);
    } else if (
      c.name === 'status' &&
      (c.udt === 'varchar' || c.udt === 'text')
    ) {
      out.push(`${qi(c.name)} IS DISTINCT FROM 'archived'`);
    }
  }

  return out;
}

export function qi(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

export function qlit(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export interface MemberPlan {
  table: string;
  level: number;
  /* the table is the branch root itself (id = branch) */
  root: boolean;
  /* columns compared with the branch id (direct members) */
  direct: string[];
  /* foreign keys to an earlier member table (indirect members) */
  via: FkMeta[];
}

export interface ExportPlan {
  members: MemberPlan[];
  /* tables whose rows are pulled in because an exported row points to them (may also be member tables) */
  references: string[];
  excluded: string[];
}

/*
 * Membership rules
 *  1. branches: the branch itself.
 *  2. A table with a branch column (branch_id, book_branch_id, from_branch_id, ... or any
 *     uuid column with a foreign key to branches) belongs when ANY of those columns is the branch.
 *     Rows with a NULL branch are global and are not exported as branch data.
 *  3. A table without such a column belongs when one of its foreign keys points to a member row
 *     (breadth first, so the chain warehouse -> location -> balance works). Actor columns
 *     (created_by ...) and hub parents (users, roles) never carry membership.
 *  4. Reference rows (optional): rows that exported rows point to and that are not members.
 */
export function planExport(
  meta: SchemaMeta,
  extraExcluded: readonly string[] = [],
): ExportPlan {
  const excluded: string[] = [];
  const usable = new Map<string, TableMeta>();

  for (const [name, table] of meta.tables) {
    if (isExcludedTable(name, extraExcluded)) {
      excluded.push(name);
    } else {
      usable.set(name, table);
    }
  }

  const members: MemberPlan[] = [];
  const memberSet = new Set<string>();

  if (usable.has(BRANCH_ROOT_TABLE)) {
    members.push({
      table: BRANCH_ROOT_TABLE,
      level: 0,
      root: true,
      direct: [],
      via: [],
    });
    memberSet.add(BRANCH_ROOT_TABLE);
  }

  const directOf = new Map<string, string[]>();

  for (const [name, table] of usable) {
    if (name === BRANCH_ROOT_TABLE) {
      continue;
    }

    const cols = branchColumns(table, meta.fks);

    if (cols.length > 0) {
      directOf.set(name, cols);
    }
  }

  for (const name of [...directOf.keys()].sort()) {
    members.push({
      table: name,
      level: 1,
      root: false,
      direct: directOf.get(name) ?? [],
      via: [],
    });
    memberSet.add(name);
  }

  let level = 1;
  let grew = true;

  while (grew) {
    grew = false;
    level += 1;

    const frozen = new Set(memberSet);
    const additions: MemberPlan[] = [];

    for (const name of [...usable.keys()].sort()) {
      if (frozen.has(name)) {
        continue;
      }

      const via = meta.fks.filter(
        (fk) =>
          fk.child === name &&
          fk.parent !== name &&
          frozen.has(fk.parent) &&
          !NO_PROPAGATION_PARENTS.has(fk.parent) &&
          !fk.childCols.some((c) => ACTOR_COLUMN.test(c)),
      );

      if (via.length > 0) {
        additions.push({ table: name, level, root: false, direct: [], via });
      }
    }

    for (const add of additions) {
      members.push(add);
      memberSet.add(add.table);
      grew = true;
    }
  }

  /*
   * reference closure: every table that an exported row (member or reference) points to.
   * A member table can be a reference table too: its "reference rows" are the rows that
   * are pointed to but are not branch members (e.g. a head-office user in created_by).
   */
  const references: string[] = [];
  const refSet = new Set<string>();
  let frontier = [...memberSet];

  while (frontier.length > 0) {
    const next: string[] = [];

    for (const child of frontier) {
      for (const fk of meta.fks) {
        if (
          fk.child === child &&
          usable.has(fk.parent) &&
          !refSet.has(fk.parent)
        ) {
          refSet.add(fk.parent);
          references.push(fk.parent);
          next.push(fk.parent);
        }
      }
    }

    frontier = next;
  }

  return { members, references: references.sort(), excluded: excluded.sort() };
}

function fkNullable(fk: FkMeta, meta: SchemaMeta): boolean {
  const table = meta.tables.get(fk.child);

  return (
    table !== undefined &&
    fk.childCols.every(
      (c) => table.columns.find((col) => col.name === c)?.nullable === true,
    )
  );
}

/*
 * Dependency order for loading (parents first). Self references are ignored here.
 * When foreign keys form a cycle (created_by -> users -> employees -> ...), the
 * edges on nullable columns are dropped from the ordering, "actor" columns first,
 * so the order stays as close to the real dependencies as possible. The edges that
 * still point forward are returned by lateForeignKeys() and are deferred in load.sql.
 */
export function loadOrder(tables: string[], meta: SchemaMeta): string[] {
  const set = new Set(tables);
  const all = meta.fks.filter(
    (fk) => fk.child !== fk.parent && set.has(fk.child) && set.has(fk.parent),
  );
  let active = all;
  let rank = 0;
  const order: string[] = [];
  const done = new Set<string>();
  let remaining = [...tables].sort();

  for (;;) {
    for (;;) {
      const ready = remaining.filter((t) =>
        active.every((fk) => fk.child !== t || done.has(fk.parent)),
      );

      if (ready.length === 0) {
        break;
      }

      for (const t of ready) {
        order.push(t);
        done.add(t);
      }

      remaining = remaining.filter((t) => !done.has(t));
    }

    if (remaining.length === 0 || rank >= 2) {
      break;
    }

    rank += 1;

    const left = new Set(remaining);
    const weak = (fk: FkMeta): boolean =>
      left.has(fk.child) &&
      fkNullable(fk, meta) &&
      (rank === 2 || fk.childCols.some((c) => ACTOR_COLUMN.test(c)));

    active = active.filter((fk) => !weak(fk));
  }

  return [...order, ...remaining];
}

/* foreign keys whose parent is loaded after (or in a later statement than) the child */
export function lateForeignKeys(
  order: string[],
  meta: SchemaMeta,
  twoStatements: ReadonlySet<string>,
): FkMeta[] {
  const pos = new Map<string, number>(order.map((t, i) => [t, i]));

  return meta.fks.filter((fk) => {
    const c = pos.get(fk.child);
    const p = pos.get(fk.parent);

    if (c === undefined || p === undefined) {
      return false;
    }

    return fk.child === fk.parent ? twoStatements.has(fk.child) : p > c;
  });
}

/* ------------------------------------------------------------------ */
/* value formats                                                       */
/* ------------------------------------------------------------------ */

/* one value in PostgreSQL COPY text format: \N for null, backslash escapes */
export function copyTextValue(value: string | null): string {
  if (value === null) {
    return '\\N';
  }

  let out = '';

  for (const ch of value) {
    switch (ch) {
      case '\\':
        out += '\\\\';
        break;
      case '\n':
        out += '\\n';
        break;
      case '\r':
        out += '\\r';
        break;
      case '\t':
        out += '\\t';
        break;
      case '\b':
        out += '\\b';
        break;
      case '\f':
        out += '\\f';
        break;
      case '\v':
        out += '\\v';
        break;
      case '\0':
        break;
      default:
        out += ch;
    }
  }

  return out;
}

export function copyTextLine(values: (string | null)[]): string {
  return `${values.map(copyTextValue).join('\t')}\n`;
}

/* one CSV cell, no formula guarding: this is a data copy and must round-trip exactly */
export function csvDataCell(value: string | null): string {
  if (value === null) {
    return '';
  }

  if (value === '' || /[",\r\n]/.test(value) || value !== value.trim()) {
    return `"${value.replace(/"/g, '""')}"`;
  }

  return value;
}

export function csvDataLine(values: (string | null)[]): string {
  return `${values.map(csvDataCell).join(',')}\r\n`;
}
