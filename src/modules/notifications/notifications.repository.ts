import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

import type {
  InboxFilter,
  InboxRow,
  NotificationCounts,
  PreferencesRow,
} from './notifications.types';

const S = 'app';

type Db = Knex | Knex.Transaction;

async function many<T>(query: Knex.QueryBuilder): Promise<T[]> {
  const rows: unknown = await query;

  return rows as T[];
}

async function first<T>(query: Knex.QueryBuilder): Promise<T | undefined> {
  const row: unknown = await query.first();

  return row as T | undefined;
}

/*
 * NTF — notification storage, recipients by permission, inbox queries.
 */
@Injectable()
export class NotificationsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ recipients ---------------------- */

  /*
   * Active users that have the permission on the branch or
   * restaurant-wide (same rule as hasPermissionForBranch: a DENY on the
   * tenant or that branch wins; parent roles are inherited).
   * branchId null → restaurant-wide grants only.
   */
  async usersWithPermission(
    db: Db,
    code: string,
    branchId: string | null,
  ): Promise<string[]> {
    const result = await db.raw<{ rows: { user_id: string }[] }>(
      `
      WITH RECURSIVE role_tree AS (
        SELECT usa.user_id, usa.scope_type, usa.branch_id,
               r.id AS source_role_id, r.parent_role_id,
               ARRAY[r.id]::uuid[] AS visited
          FROM ${S}.sec_user_scope_assignments usa
          JOIN ${S}.sec_roles r ON r.id = usa.role_id
          JOIN ${S}.sec_users u ON u.id = usa.user_id
         WHERE r.is_active = TRUE
           AND u.status = 'active'
           AND usa.scope_type IN ('tenant', 'branch')
           AND usa.effective_from <= now()
           AND (usa.effective_to IS NULL OR usa.effective_to > now())
        UNION ALL
        SELECT rt.user_id, rt.scope_type, rt.branch_id,
               p.id, p.parent_role_id, rt.visited || p.id
          FROM role_tree rt
          JOIN ${S}.sec_roles p ON p.id = rt.parent_role_id
         WHERE p.is_active = TRUE AND NOT p.id = ANY(rt.visited)
      ),
      grants AS (
        SELECT rt.user_id, rt.scope_type, rt.branch_id, rp.effect
          FROM role_tree rt
          JOIN ${S}.sec_role_permissions rp ON rp.role_id = rt.source_role_id
          JOIN ${S}.sec_permissions p
            ON p.id = rp.permission_id AND p.is_active = TRUE AND p.code = ?
      )
      SELECT user_id
        FROM grants
       GROUP BY user_id
      HAVING NOT COALESCE(bool_or(effect = 'deny'
               AND (scope_type = 'tenant' OR branch_id = CAST(? AS uuid))), FALSE)
         AND COALESCE(bool_or(effect = 'allow'
               AND (scope_type = 'tenant' OR branch_id = CAST(? AS uuid))), FALSE)
      `,
      [code, branchId, branchId],
    );

    return result.rows.map((row) => row.user_id);
  }

  async activeUsers(db: Db, ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];

    const rows = await many<{ id: string }>(
      db
        .from(`${S}.sec_users`)
        .select('id')
        .whereIn('id', ids)
        .andWhere({ status: 'active' }),
    );

    return rows.map((row) => row.id);
  }

  /*
   * The user linked to an employee (sec_users.employee_id).
   */
  async userOfEmployee(db: Db, employeeId: string): Promise<string | null> {
    const row = await first<{ id: string }>(
      db.from(`${S}.sec_users`).select('id').where({ employee_id: employeeId }),
    );

    return row?.id ?? null;
  }

  async employeeInfo(
    db: Db,
    employeeId: string,
  ): Promise<{ name: string; user_id: string | null } | null> {
    const row = await first<{ name: string; user_id: string | null }>(
      db
        .from(`${S}.hr_employees as e`)
        .leftJoin(`${S}.sec_users as u`, 'u.employee_id', 'e.id')
        .select('e.full_name as name', 'u.id as user_id')
        .where('e.id', employeeId),
    );

    return row ?? null;
  }

  async userName(db: Db, userId: string): Promise<string | null> {
    const row = await first<{ full_name: string }>(
      db.from(`${S}.sec_users`).select('full_name').where({ id: userId }),
    );

    return row?.full_name ?? null;
  }

  async branchCurrency(db: Db, branchId: string): Promise<string | null> {
    const row = await first<{ currency_code: string }>(
      db.from(`${S}.branches`).select('currency_code').where({ id: branchId }),
    );

    return row?.currency_code ?? null;
  }

  async warehouseName(db: Db, warehouseId: string): Promise<string | null> {
    const row = await first<{ name: string }>(
      db.from(`${S}.warehouses`).select('name').where({ id: warehouseId }),
    );

    return row?.name ?? null;
  }

  async unitCode(db: Db, unitId: string): Promise<string | null> {
    const row = await first<{ code: string }>(
      db.from(`${S}.uom_units`).select('code').where({ id: unitId }),
    );

    return row?.code ?? null;
  }

  async unitName(db: Db, unitId: string): Promise<string | null> {
    const row = await first<{ name: string }>(
      db.from(`${S}.uom_units`).select('name').where({ id: unitId }),
    );

    return row?.name ?? null;
  }

  async isNewLoginOrigin(
    db: Db,
    userId: string,
    sessionId: string,
    deviceId: string | null,
    ipAddress: string | null,
  ): Promise<boolean> {
    if (!deviceId && !ipAddress) return false;

    const previous = db
      .from(`${S}.sec_sessions`)
      .where('user_id', userId)
      .whereNot('id', sessionId);

    const any = await first<{ id: string }>(previous.clone().select('id'));

    if (!any) return false;

    const same = await first<{ id: string }>(
      deviceId
        ? previous.clone().select('id').where('device_id', deviceId)
        : previous
            .clone()
            .select('id')
            .whereRaw('ip_address::text = CAST(? AS text)', [ipAddress]),
    );

    return !same;
  }

  /* ------------------------------ preferences --------------------- */

  preferencesOf(db: Db, userIds: string[]): Promise<PreferencesRow[]> {
    if (userIds.length === 0) return Promise.resolve([]);

    return many(
      db
        .from(`${S}.ntf_user_preferences`)
        .select('*')
        .whereIn('user_id', userIds),
    );
  }

  async upsertPreferences(
    userId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await this.knex('ntf_user_preferences')
      .withSchema(S)
      .insert({ user_id: userId, ...data })
      .onConflict('user_id')
      .merge(data);
  }

  /* ------------------------------ writing ------------------------- */

  /*
   * null when the dedupe key was already used.
   */
  async insertNotification(
    db: Db,
    data: Record<string, unknown>,
  ): Promise<string | null> {
    const rows = await many<{ id: string }>(
      db('ntf_notifications')
        .withSchema(S)
        .insert(data)
        .onConflict('dedupe_key')
        .ignore()
        .returning('id'),
    );

    return rows[0]?.id ?? null;
  }

  /*
   * The open group row of a user (same key, unread, last hour).
   */
  findGroupRow(
    db: Db,
    userId: string,
    groupKey: string,
  ): Promise<{ id: string } | undefined> {
    return first(
      db
        .from(`${S}.ntf_recipients`)
        .select('id')
        .where({ user_id: userId, group_key: groupKey })
        .whereNull('read_at')
        .whereNull('archived_at')
        .whereNull('resolved_at')
        .andWhere('created_at', '>', db.raw(`now() - interval '1 hour'`))
        .orderBy('created_at', 'desc')
        .forUpdate(),
    );
  }

  async addToGroup(
    db: Db,
    rowId: string,
    notificationId: string,
  ): Promise<void> {
    await db('ntf_recipients')
      .withSchema(S)
      .where({ id: rowId })
      .update({
        notification_id: notificationId,
        notification_ids: db.raw('array_append(notification_ids, ?::uuid)', [
          notificationId,
        ]),
        created_at: db.fn.now(),
      });
  }

  async insertRecipients(
    db: Db,
    rows: Record<string, unknown>[],
  ): Promise<{ id: string; user_id: string }[]> {
    if (rows.length === 0) return [];

    const inserted: unknown = await db('ntf_recipients')
      .withSchema(S)
      .insert(rows)
      .returning(['id', 'user_id']);

    return inserted as { id: string; user_id: string }[];
  }

  /*
   * Open action rows that contain one of these events.
   */
  openRowsFor(
    db: Db,
    notificationIds: string[],
  ): Promise<
    {
      id: string;
      user_id: string;
      notification_id: string;
      notification_ids: string[];
    }[]
  > {
    if (notificationIds.length === 0) return Promise.resolve([]);

    return many(
      db
        .from(`${S}.ntf_recipients`)
        .select('id', 'user_id', 'notification_id', 'notification_ids')
        .whereRaw('notification_ids && ?::uuid[]', [notificationIds])
        .whereNull('resolved_at')
        .forUpdate(),
    );
  }

  async actionNotificationIds(
    db: Db,
    entityKind: string,
    entityId: string,
    types: string[] | undefined,
  ): Promise<string[]> {
    const query = db.from(`${S}.ntf_notifications`).select('id').where({
      entity_kind: entityKind,
      entity_id: entityId,
    });

    void query.whereIn('priority', ['action', 'urgent']);

    if (types && types.length > 0) void query.whereIn('type', types);

    const rows = await many<{ id: string }>(query);

    return rows.map((row) => row.id);
  }

  async updateRecipient(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('ntf_recipients').withSchema(S).where({ id }).update(data);
  }

  /* ------------------------------ inbox --------------------------- */

  private applyFilter(query: Knex.QueryBuilder, filter: InboxFilter): void {
    if (filter.status === 'unread') void query.whereNull('r.read_at');
    if (filter.status === 'read') void query.whereNotNull('r.read_at');
    if (filter.priority) void query.where('n.priority', filter.priority);
    if (filter.categories && filter.categories.length > 0)
      void query.whereIn('n.category', filter.categories);
    if (filter.branch_id) void query.where('n.branch_id', filter.branch_id);
    if (filter.from) void query.where('r.created_at', '>=', filter.from);
    if (filter.to)
      void query.where(
        'r.created_at',
        '<',
        this.knex.raw(`CAST(? AS date) + 1`, [filter.to]),
      );
    if (filter.q) {
      const term = `%${filter.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

      void query.where((builder) => {
        void builder
          .whereILike('n.entity_label', term)
          .orWhereILike('actor.full_name', term)
          .orWhereILike('b.name', term)
          .orWhereRaw('n.params::text ILIKE ?', [term]);
      });
    }
  }

  private inboxBase(userId: string): Knex.QueryBuilder {
    return this.knex
      .from(`${S}.ntf_recipients as r`)
      .join(`${S}.ntf_notifications as n`, 'n.id', 'r.notification_id')
      .leftJoin(`${S}.branches as b`, 'b.id', 'n.branch_id')
      .leftJoin(`${S}.sec_users as actor`, 'actor.id', 'n.actor_user_id')
      .where('r.user_id', userId)
      .whereNull('r.archived_at');
  }

  listInbox(
    userId: string,
    filter: InboxFilter,
    cursor: { ts: string; id: string } | null,
    limit: number,
  ): Promise<InboxRow[]> {
    const query = this.inboxBase(userId).select(
      'r.id',
      'r.read_at',
      'r.resolved_at',
      'r.archived_at',
      'r.created_at',
      this.knex.raw(
        `to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts`,
      ),
      'r.group_key',
      this.knex.raw('cardinality(r.notification_ids) AS group_count'),
      'n.type',
      'n.category',
      'n.priority',
      'n.params',
      'n.entity_kind',
      'n.entity_id',
      'n.entity_label',
      'n.branch_id',
      'b.name as branch_name',
      'n.actor_user_id',
      'actor.full_name as actor_name',
    );

    this.applyFilter(query, filter);

    if (cursor) {
      void query.whereRaw(
        '(r.created_at, r.id) < (CAST(? AS timestamptz), CAST(? AS uuid))',
        [cursor.ts, cursor.id],
      );
    }

    return many(
      query
        .orderBy([
          { column: 'r.created_at', order: 'desc' },
          { column: 'r.id', order: 'desc' },
        ])
        .limit(limit + 1),
    );
  }

  async counts(userId: string): Promise<NotificationCounts> {
    const totals = await first<Omit<NotificationCounts, 'by_category'>>(
      this.inboxBase(userId).select(
        this.knex.raw('count(*)::int AS "all"'),
        this.knex.raw(
          '(count(*) FILTER (WHERE r.read_at IS NULL))::int AS unread',
        ),
        this.knex.raw(
          '(count(*) FILTER (WHERE r.read_at IS NOT NULL))::int AS read',
        ),
        this.knex.raw(
          `(count(*) FILTER (WHERE n.priority = 'urgent'))::int AS urgent`,
        ),
        this.knex.raw(
          `(count(*) FILTER (WHERE n.priority = 'action' AND r.resolved_at IS NULL))::int AS action_pending`,
        ),
      ),
    );
    const byCategory = await many<{ category: string; n: number }>(
      this.inboxBase(userId)
        .whereNull('r.read_at')
        .select('n.category', this.knex.raw('count(*)::int AS n'))
        .groupBy('n.category'),
    );

    return {
      all: totals?.all ?? 0,
      unread: totals?.unread ?? 0,
      read: totals?.read ?? 0,
      urgent: totals?.urgent ?? 0,
      action_pending: totals?.action_pending ?? 0,
      by_category: Object.fromEntries(
        byCategory.map((row) => [row.category, row.n]),
      ),
    };
  }

  findOwn(
    userId: string,
    id: string,
  ): Promise<{ id: string; archived_at: Date | null } | undefined> {
    return first(
      this.knex
        .from(`${S}.ntf_recipients`)
        .select('id', 'archived_at')
        .where({ id, user_id: userId }),
    );
  }

  findView(userId: string, id: string): Promise<InboxRow | undefined> {
    return first(
      this.knex
        .from(`${S}.ntf_recipients as r`)
        .join(`${S}.ntf_notifications as n`, 'n.id', 'r.notification_id')
        .leftJoin(`${S}.branches as b`, 'b.id', 'n.branch_id')
        .leftJoin(`${S}.sec_users as actor`, 'actor.id', 'n.actor_user_id')
        .where({ 'r.id': id, 'r.user_id': userId })
        .select(
          'r.id',
          'r.read_at',
          'r.resolved_at',
          'r.archived_at',
          'r.created_at',
          'r.group_key',
          this.knex.raw('cardinality(r.notification_ids) AS group_count'),
          'n.type',
          'n.category',
          'n.priority',
          'n.params',
          'n.entity_kind',
          'n.entity_id',
          'n.entity_label',
          'n.branch_id',
          'b.name as branch_name',
          'n.actor_user_id',
          'actor.full_name as actor_name',
        ),
    );
  }

  /*
   * Bulk update of the user's rows that match the filter.
   */
  async bulkUpdate(
    userId: string,
    filter: InboxFilter,
    data: Record<string, unknown>,
  ): Promise<number> {
    const ids = this.inboxBase(userId).select('r.id');

    this.applyFilter(ids, filter);

    return this.knex('ntf_recipients')
      .withSchema(S)
      .whereIn('id', ids)
      .update(data);
  }

  async unarchiveBatch(userId: string, archivedAt: string): Promise<number> {
    return this.knex('ntf_recipients')
      .withSchema(S)
      .where({ user_id: userId })
      .andWhere('archived_at', archivedAt)
      .update({ archived_at: null });
  }
}
