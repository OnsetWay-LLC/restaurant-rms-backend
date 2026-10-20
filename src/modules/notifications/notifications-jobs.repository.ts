import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';

type Db = Knex | Knex.Transaction;

const S = 'app';

/*
 * uuid list as one Postgres array literal (one binding).
 */
function pgArray(ids: string[]): string {
  return `{${ids.join(',')}}`;
}

async function rows<T>(db: Db, sql: string, bindings: unknown[]): Promise<T[]> {
  const result = await db.raw<{ rows: T[] }>(
    sql,
    bindings as Knex.RawBinding[],
  );

  return result.rows;
}

export interface NtfSettings {
  scheduler_enabled: boolean;
  daily_run_hour: number;
  shift_reminder_minutes: number;
  absent_after_minutes: number;
  missing_checkout_minutes: number;
  document_expiry_days: number;
  contract_ending_days: number;
  probation_ending_days: number;
  period_closing_days: number;
  overdue_approval_hours: number;
  retention_read_days: number;
  retention_all_days: number;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface JobRunRow {
  job_code: string;
  last_run_at: Date | null;
  last_run_date: string | null;
  last_status: string | null;
  last_count: number | null;
  last_error: string | null;
}

export interface ShiftRow {
  id: string;
  branch_id: string;
  branch_name: string;
  employee_id: string;
  employee_name: string;
  user_id: string | null;
  date: string;
  start: string;
  end: string;
  shift_name: string | null;
}

export interface DocumentRow {
  id: string;
  document_type: string;
  document_number: string | null;
  expiry_date: string;
  days_left: number;
  employee_id: string;
  employee_name: string;
  branch_id: string | null;
  user_id: string | null;
}

export interface ContractRow {
  id: string;
  contract_type: string;
  end_date: string;
  days_left: number;
  employee_id: string;
  employee_name: string;
  branch_id: string | null;
}

export interface BatchRow {
  batch_id: string;
  batch_no: string;
  expiry_date: string;
  days_left: number;
  item_name: string;
  sku: string;
  branch_id: string | null;
  qty: string;
  uom_code: string | null;
  uom_name: string | null;
}

export interface PeriodRow {
  id: string;
  fiscal_year: number;
  period_number: number;
  start_date: string;
  end_date: string;
  days_left: number;
}

export interface OverdueRow {
  user_id: string;
  count: number;
  oldest_at: Date;
}

const SHIFT_SELECT = `
  SELECT a.id, a.branch_id, b.name AS branch_name,
         e.id AS employee_id, e.full_name AS employee_name,
         u.id AS user_id,
         to_char(a.work_date, 'YYYY-MM-DD') AS date,
         to_char(a.planned_start_at AT TIME ZONE b.timezone_code, 'HH24:MI') AS start,
         to_char(a.planned_end_at AT TIME ZONE b.timezone_code, 'HH24:MI') AS "end",
         t.name AS shift_name
    FROM ${S}.att_shift_assignments a
    JOIN ${S}.hr_employees e ON e.id = a.employee_id AND e.employment_status = 'active'
    JOIN ${S}.branches b ON b.id = a.branch_id
    LEFT JOIN ${S}.att_shift_templates t ON t.id = a.shift_template_id
    LEFT JOIN ${S}.sec_users u ON u.employee_id = e.id AND u.status = 'active'`;

const PUNCH = (direction: string): string => `
  SELECT 1 FROM ${S}.att_check_ins c
   WHERE c.employee_id = a.employee_id AND c.work_date = a.work_date
     AND c.direction = '${direction}' AND c.voided_at IS NULL`;

/*
 * NTF N-5 — the reads of the scheduled jobs, the settings and the
 * announcements.
 */
@Injectable()
export class NotificationsJobsRepository {
  constructor(private readonly databaseService: DatabaseService) {}

  get knex(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ settings ------------------------ */

  async settings(db: Db = this.knex): Promise<NtfSettings> {
    const row = (await db
      .from(`${S}.ntf_settings`)
      .select('*')
      .where({ id: 1 })
      .first()) as NtfSettings | undefined;

    if (!row) throw new Error('ntf_settings row is missing (run migrations).');

    return row;
  }

  async updateSettings(data: Record<string, unknown>): Promise<void> {
    await this.knex('ntf_settings').withSchema(S).where({ id: 1 }).update(data);
  }

  async nearExpiryDays(db: Db): Promise<number> {
    const row = (await db
      .from(`${S}.inv_settings`)
      .select('near_expiry_alert_days')
      .where({ id: 1 })
      .first()) as { near_expiry_alert_days: number } | undefined;

    return row?.near_expiry_alert_days ?? 30;
  }

  /*
   * Restaurant-local date and hour.
   */
  async localNow(db: Db = this.knex): Promise<{ today: string; hour: number }> {
    const [row] = await rows<{ today: string; hour: number }>(
      db,
      `SELECT to_char(x.local, 'YYYY-MM-DD') AS today,
              EXTRACT(HOUR FROM x.local)::int AS hour
         FROM (SELECT COALESCE(
                 (SELECT now() AT TIME ZONE timezone FROM ${S}.restaurant_profile LIMIT 1),
                 now()::timestamp) AS local) x`,
      [],
    );

    return row;
  }

  /* ------------------------------ job runs ------------------------ */

  jobRuns(): Promise<JobRunRow[]> {
    return this.knex
      .from(`${S}.ntf_job_runs`)
      .select(
        'job_code',
        'last_run_at',
        this.knex.raw(`to_char(last_run_date, 'YYYY-MM-DD') AS last_run_date`),
        'last_status',
        'last_count',
        'last_error',
      );
  }

  async tryJobLock(trx: Knex.Transaction, code: string): Promise<boolean> {
    const [row] = await rows<{ ok: boolean }>(
      trx,
      `SELECT pg_try_advisory_xact_lock(hashtext(?)) AS ok`,
      [`ntf_job:${code}`],
    );

    return row?.ok === true;
  }

  async recordRun(
    db: Db,
    code: string,
    today: string,
    status: 'ok' | 'error',
    count: number,
    error: string | null,
  ): Promise<void> {
    const data = {
      job_code: code,
      last_run_at: new Date(),
      last_run_date: today,
      last_status: status,
      last_count: count,
      last_error: error ? error.slice(0, 500) : null,
    };

    await db('ntf_job_runs')
      .withSchema(S)
      .insert(data)
      .onConflict('job_code')
      .merge(data);
  }

  /* ------------------------------ helpers ------------------------- */

  /*
   * Entities that still have an open (unresolved) row of this type.
   */
  async openEntityIds(db: Db, type: string): Promise<string[]> {
    const result = await rows<{ entity_id: string }>(
      db,
      `SELECT DISTINCT n.entity_id
         FROM ${S}.ntf_notifications n
         JOIN ${S}.ntf_recipients r ON r.notification_ids @> ARRAY[n.id]
        WHERE n.type = ? AND n.entity_id IS NOT NULL AND r.resolved_at IS NULL`,
      [type],
    );

    return result.map((row) => row.entity_id);
  }

  async existingDedupeKeys(db: Db, keys: string[]): Promise<Set<string>> {
    if (keys.length === 0) return new Set();

    const result = (await db
      .from(`${S}.ntf_notifications`)
      .select('dedupe_key')
      .whereIn('dedupe_key', keys)) as { dedupe_key: string }[];

    return new Set(result.map((row) => row.dedupe_key));
  }

  /* ------------------------------ attendance ---------------------- */

  shiftsStartingWithin(db: Db, minutes: number): Promise<ShiftRow[]> {
    return rows(
      db,
      `${SHIFT_SELECT}
        WHERE a.planned_start_at > now()
          AND a.planned_start_at <= now() + make_interval(mins => CAST(? AS int))
          AND u.id IS NOT NULL
          AND NOT EXISTS (${PUNCH('check_in')})`,
      [minutes],
    );
  }

  shiftsMissingCheckout(db: Db, minutes: number): Promise<ShiftRow[]> {
    return rows(
      db,
      `${SHIFT_SELECT}
        WHERE a.planned_end_at + make_interval(mins => CAST(? AS int)) <= now()
          AND a.planned_end_at > now() - interval '24 hours'
          AND u.id IS NOT NULL
          AND EXISTS (${PUNCH('check_in')})
          AND NOT EXISTS (${PUNCH('check_out')})`,
      [minutes],
    );
  }

  /*
   * Shift started X minutes ago, no check-in, no approved leave.
   */
  shiftsAbsent(db: Db, minutes: number): Promise<ShiftRow[]> {
    return rows(
      db,
      `${SHIFT_SELECT}
        WHERE a.planned_start_at + make_interval(mins => CAST(? AS int)) <= now()
          AND a.planned_start_at > now() - interval '16 hours'
          AND NOT EXISTS (${PUNCH('check_in')})
          AND NOT EXISTS (
            SELECT 1 FROM ${S}.att_leave_requests l
             WHERE l.employee_id = a.employee_id AND l.status = 'approved'
               AND a.work_date BETWEEN l.start_date AND l.end_date)`,
      [minutes],
    );
  }

  /* ------------------------------ HR ------------------------------ */

  documentsExpiringBy(
    db: Db,
    today: string,
    days: number,
  ): Promise<DocumentRow[]> {
    return rows(
      db,
      `SELECT d.id, d.document_type, d.document_number,
              to_char(d.expiry_date, 'YYYY-MM-DD') AS expiry_date,
              (d.expiry_date - CAST(? AS date))::int AS days_left,
              e.id AS employee_id, e.full_name AS employee_name, e.branch_id,
              u.id AS user_id
         FROM ${S}.hr_employee_documents d
         JOIN ${S}.hr_employees e ON e.id = d.employee_id AND e.employment_status = 'active'
         LEFT JOIN ${S}.sec_users u ON u.employee_id = e.id AND u.status = 'active'
        WHERE d.status = 'active' AND d.expiry_date IS NOT NULL
          AND d.expiry_date <= CAST(? AS date) + CAST(? AS int)`,
      [today, today, days],
    );
  }

  contractsEndingBy(
    db: Db,
    today: string,
    days: number,
    probation: boolean,
  ): Promise<ContractRow[]> {
    return rows(
      db,
      `SELECT c.id, c.contract_type, to_char(c.end_date, 'YYYY-MM-DD') AS end_date,
              (c.end_date - CAST(? AS date))::int AS days_left,
              e.id AS employee_id, e.full_name AS employee_name, e.branch_id
         FROM ${S}.hr_contracts c
         JOIN ${S}.hr_employees e ON e.id = c.employee_id AND e.employment_status = 'active'
        WHERE c.status = 'active' AND c.end_date IS NOT NULL
          AND c.end_date >= CAST(? AS date)
          AND c.end_date <= CAST(? AS date) + CAST(? AS int)
          AND (c.contract_type = 'probation') = CAST(? AS boolean)`,
      [today, today, today, days, probation],
    );
  }

  /* ------------------------------ inventory ----------------------- */

  /*
   * Batches still in stock (per branch), not blocked, expiring within
   * `days` or already expired.
   */
  batchesExpiringBy(db: Db, today: string, days: number): Promise<BatchRow[]> {
    return rows(
      db,
      `SELECT b.id AS batch_id, b.batch_no,
              to_char(b.expiry_date, 'YYYY-MM-DD') AS expiry_date,
              (b.expiry_date - CAST(? AS date))::int AS days_left,
              i.name AS item_name, i.sku, m.branch_id,
              SUM(m.qty_signed)::text AS qty, u.code AS uom_code,
              u.name AS uom_name
         FROM ${S}.inv_stock_movements m
         JOIN ${S}.inv_batches b ON b.id = m.batch_id
         JOIN ${S}.inv_items i ON i.id = b.item_id
         LEFT JOIN ${S}.uom_units u ON u.id = i.base_uom_id
        WHERE b.is_blocked = false
          AND b.expiry_date <= CAST(? AS date) + CAST(? AS int)
        GROUP BY b.id, b.batch_no, b.expiry_date, i.name, i.sku, m.branch_id, u.code, u.name
       HAVING SUM(m.qty_signed) > 0`,
      [today, today, days],
    );
  }

  /* ------------------------------ accounting ---------------------- */

  periodsClosingBy(db: Db, today: string, days: number): Promise<PeriodRow[]> {
    return rows(
      db,
      `SELECT id, fiscal_year, period_number,
              to_char(start_date, 'YYYY-MM-DD') AS start_date,
              to_char(end_date, 'YYYY-MM-DD') AS end_date,
              (end_date - CAST(? AS date))::int AS days_left
         FROM ${S}.acc_periods
        WHERE status = 'open'
          AND end_date >= CAST(? AS date)
          AND end_date <= CAST(? AS date) + CAST(? AS int)`,
      [today, today, today, days],
    );
  }

  /* ------------------------------ notifications ------------------- */

  overdueApprovals(db: Db, hours: number): Promise<OverdueRow[]> {
    return rows(
      db,
      `SELECT r.user_id,
              SUM(cardinality(r.notification_ids))::int AS count,
              MIN(r.created_at) AS oldest_at
         FROM ${S}.ntf_recipients r
         JOIN ${S}.ntf_notifications n ON n.id = r.notification_id
         JOIN ${S}.sec_users u ON u.id = r.user_id AND u.status = 'active'
        WHERE r.resolved_at IS NULL AND r.archived_at IS NULL
          AND n.priority = 'action' AND n.category = 'approvals'
          AND n.type <> 'approvals.overdue_digest'
          AND r.created_at < now() - make_interval(hours => CAST(? AS int))
        GROUP BY r.user_id`,
      [hours],
    );
  }

  /*
   * Read rows (and closed tasks) after `readDays`, every row after
   * `allDays`; then the events nobody holds any more.
   */
  async purge(
    db: Db,
    readDays: number,
    allDays: number,
  ): Promise<{ recipients: number; notifications: number }> {
    const recipients = await db.raw<{ rowCount: number }>(
      `DELETE FROM ${S}.ntf_recipients r
        USING ${S}.ntf_notifications n
        WHERE n.id = r.notification_id
          AND ((r.created_at < now() - make_interval(days => CAST(? AS int))
                AND r.read_at IS NOT NULL
                AND (r.resolved_at IS NOT NULL OR n.priority <> 'action'))
               OR r.created_at < now() - make_interval(days => CAST(? AS int)))`,
      [readDays, allDays],
    );
    const notifications = await db.raw<{ rowCount: number }>(
      `DELETE FROM ${S}.ntf_notifications n
        WHERE n.created_at < now() - make_interval(days => CAST(? AS int))
          AND NOT EXISTS (
            SELECT 1 FROM ${S}.ntf_recipients r
             WHERE r.notification_ids @> ARRAY[n.id])
          AND NOT EXISTS (
            SELECT 1 FROM ${S}.ntf_announcements a
             WHERE a.notification_id = n.id AND a.withdrawn_at IS NULL)`,
      [readDays],
    );

    return {
      recipients: recipients.rowCount ?? 0,
      notifications: notifications.rowCount ?? 0,
    };
  }

  /* ------------------------------ announcements ------------------- */

  async audienceUsers(
    db: Db,
    audience: 'all' | 'branches' | 'roles',
    branchIds: string[],
    roleIds: string[],
  ): Promise<string[]> {
    let condition = 'TRUE';
    const bindings: unknown[] = [];

    if (audience === 'branches') {
      condition = `(EXISTS (
          SELECT 1 FROM ${S}.sec_user_scope_assignments s
           WHERE s.user_id = u.id
             AND (s.effective_to IS NULL OR s.effective_to > now())
             AND (s.scope_type = 'tenant' OR s.branch_id = ANY(CAST(? AS uuid[]))))
        OR EXISTS (
          SELECT 1 FROM ${S}.hr_employees e
           WHERE e.id = u.employee_id AND e.branch_id = ANY(CAST(? AS uuid[]))))`;
      bindings.push(pgArray(branchIds), pgArray(branchIds));
    }

    if (audience === 'roles') {
      condition = `EXISTS (
          SELECT 1 FROM ${S}.sec_user_scope_assignments s
           WHERE s.user_id = u.id
             AND (s.effective_to IS NULL OR s.effective_to > now())
             AND s.role_id = ANY(CAST(? AS uuid[])))`;
      bindings.push(pgArray(roleIds));
    }

    const result = await rows<{ id: string }>(
      db,
      `SELECT u.id FROM ${S}.sec_users u WHERE u.status = 'active' AND ${condition}`,
      bindings,
    );

    return result.map((row) => row.id);
  }

  async countExisting(db: Db, table: string, ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;

    const [row] = (await db
      .from(`${S}.${table}`)
      .whereIn('id', ids)
      .count<{ n: string }[]>({ n: '*' })) as { n: string }[];

    return Number(row?.n ?? 0);
  }

  async notificationIdByDedupe(db: Db, key: string): Promise<string | null> {
    const row = (await db
      .from(`${S}.ntf_notifications`)
      .select('id')
      .where({ dedupe_key: key })
      .first()) as { id: string } | undefined;

    return row?.id ?? null;
  }

  async recipientsCount(db: Db, notificationId: string): Promise<number> {
    const [row] = (await db
      .from(`${S}.ntf_recipients`)
      .where({ notification_id: notificationId })
      .count<{ n: string }[]>({ n: '*' })) as { n: string }[];

    return Number(row?.n ?? 0);
  }

  async insertAnnouncement(
    db: Db,
    data: Record<string, unknown>,
  ): Promise<string> {
    const inserted: unknown = await db('ntf_announcements')
      .withSchema(S)
      .insert(data)
      .returning('id');

    return (inserted as { id: string }[])[0].id;
  }

  async updateAnnouncement(
    db: Db,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await db('ntf_announcements').withSchema(S).where({ id }).update(data);
  }

  findAnnouncement(db: Db, id: string): Promise<AnnouncementRow | undefined> {
    return this.announcementsQuery(db).where('a.id', id).first() as Promise<
      AnnouncementRow | undefined
    >;
  }

  listAnnouncements(
    createdBy: string | null,
    includeWithdrawn: boolean,
    limit: number,
    offset: number,
  ): Promise<AnnouncementRow[]> {
    const query = this.announcementsQuery(this.knex);

    if (createdBy) void query.where('a.created_by', createdBy);
    if (!includeWithdrawn) void query.whereNull('a.withdrawn_at');

    return query.orderBy('a.created_at', 'desc').limit(limit).offset(offset);
  }

  /*
   * Withdraw: the rows leave every inbox (archived); returns the users.
   */
  async archiveAnnouncementRows(
    db: Db,
    notificationId: string,
  ): Promise<string[]> {
    const updated: unknown = await db('ntf_recipients')
      .withSchema(S)
      .where({ notification_id: notificationId })
      .whereNull('archived_at')
      .update({ archived_at: new Date(), resolved_at: new Date() })
      .returning('user_id');

    return (updated as { user_id: string }[]).map((row) => row.user_id);
  }

  async actorName(db: Db, userId: string): Promise<string | null> {
    const row: unknown = await db
      .from(`${S}.sec_users`)
      .select('full_name')
      .where({ id: userId })
      .first();

    return (row as { full_name: string } | undefined)?.full_name ?? null;
  }

  private announcementsQuery(db: Db): Knex.QueryBuilder {
    return db
      .from(`${S}.ntf_announcements as a`)
      .leftJoin(`${S}.sec_users as u`, 'u.id', 'a.created_by')
      .select(
        'a.id',
        'a.title',
        'a.body',
        'a.audience_type',
        'a.branch_ids',
        'a.role_ids',
        'a.recipients_count',
        'a.created_by',
        'u.full_name as created_by_name',
        'a.created_at',
        'a.withdrawn_at',
        'a.withdrawn_by',
        'a.notification_id',
      );
  }
}

export interface AnnouncementRow {
  id: string;
  title: string;
  body: string;
  audience_type: 'all' | 'branches' | 'roles';
  branch_ids: string[];
  role_ids: string[];
  recipients_count: number;
  created_by: string | null;
  created_by_name: string | null;
  created_at: Date;
  withdrawn_at: Date | null;
  withdrawn_by: string | null;
  notification_id: string | null;
}
