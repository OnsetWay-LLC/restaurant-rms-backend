import {
  Injectable,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { buildCsv } from '../common/csv-writer';
import type { CsvValue } from '../common/csv-writer';

const APP = 'app';
const MAX_JSON_CHARS = 30000;
const MAX_STRING = 2000;
const MAX_DEPTH = 6;
const SETTINGS_TTL_MS = 60000;
const DEFAULT_REDACT =
  /(pass(word)?|(^|_)pin(_|$)|secret|token|(^|_)otp(_|$)|hash|authorization|cvv|card_number|private_key|api_key|approval_code|verification_code|device_token)/i;

export type AuditSeverity = 'info' | 'warning' | 'critical';
export type AuditSource = 'http' | 'service' | 'system';

/*
 * One event of the unified audit log (FR-AUD-001). Other modules call
 * AuditLogService.record() with this shape. SysAuditService also mirrors
 * its rows here, and AuditInterceptor writes the HTTP-level events.
 */
export interface AuditLogEvent {
  module: string;
  action: string;
  entityType: string;
  entityId?: string | null;
  actorUserId?: string | null;
  actorName?: string | null;
  branchId?: string | null;
  severity?: AuditSeverity;
  source?: AuditSource;
  before?: unknown;
  after?: unknown;
  details?: unknown;
  ip?: string | null;
}

export interface AuditLogRow {
  id: string;
  occurred_at: Date;
  module: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  actor_user_id: string | null;
  actor_name: string | null;
  branch_id: string | null;
  severity: AuditSeverity;
  source: AuditSource;
  before_data: unknown;
  after_data: unknown;
  details: unknown;
  ip: string | null;
}

export interface AuditSettingsRow {
  id: number;
  retention_days: number;
  log_sensitive_reads: boolean;
  extra_redact_keys: string[];
  last_purge_at: Date | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface AuditSearchQuery {
  actor_user_id?: string;
  module?: string;
  action?: string;
  entity_type?: string;
  entity_id?: string;
  branch_id?: string;
  severity?: AuditSeverity;
  q?: string;
  from?: string;
  to?: string;
  page: number;
  limit: number;
}

export interface AuditSearchResult {
  items: AuditLogRow[];
  total: number;
  page: number;
  limit: number;
}

/* YYYY-MM-DD that is a real calendar day (2026-13-99 is not) */
function assertRealDate(value: string, field: string): void {
  const parsed = new Date(`${value}T00:00:00.000Z`);

  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  ) {
    throw new UnprocessableEntityException({
      code: 'INVALID_DATE',
      message: `${field} must be a real calendar date (YYYY-MM-DD)`,
    });
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

@Injectable()
export class AuditLogService {
  private readonly logger = new Logger(AuditLogService.name);
  private settingsCache: { at: number; row: AuditSettingsRow } | null = null;

  constructor(private readonly databaseService: DatabaseService) {}

  /* ------------------------------ write ------------------------------ */

  /*
   * Never throws when it uses its own connection: auditing must not break
   * the audited operation. Inside a caller's transaction a failure is
   * rethrown (the transaction is poisoned anyway).
   */
  async record(
    event: AuditLogEvent,
    db?: Knex | Knex.Transaction,
  ): Promise<void> {
    const connection = db ?? this.databaseService.getConnection();

    try {
      const extra = (await this.getSettings()).extra_redact_keys;

      await connection('aud_events')
        .withSchema(APP)
        .insert({
          module: event.module.slice(0, 10),
          action: event.action.slice(0, 120),
          entity_type: event.entityType.slice(0, 80),
          entity_id: event.entityId
            ? String(event.entityId).slice(0, 100)
            : null,
          actor_user_id: event.actorUserId ?? null,
          actor_name: event.actorName ? event.actorName.slice(0, 200) : null,
          branch_id: event.branchId ?? null,
          severity: event.severity ?? 'info',
          source: event.source ?? 'service',
          before_data: this.json(event.before, extra),
          after_data: this.json(event.after, extra),
          details: this.json(event.details, extra),
          ip: event.ip ? event.ip.slice(0, 64) : null,
        });
    } catch (error) {
      this.logger.error(
        `Audit write failed for ${event.action}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );

      if (db) {
        throw error;
      }
    }
  }

  /* redact + bound + stringify (jsonb parameter) */
  private json(value: unknown, extraKeys: string[]): string | null {
    if (value === undefined || value === null) {
      return null;
    }

    const extra = new Set(extraKeys.map((key) => key.toLowerCase()));
    const clean = this.redact(value, extra, 0);
    const text = JSON.stringify(clean);

    if (text.length > MAX_JSON_CHARS) {
      return JSON.stringify({ _truncated: true, preview: text.slice(0, 2000) });
    }

    return text;
  }

  redact(value: unknown, extra: Set<string>, depth: number): unknown {
    if (value === null || value === undefined) {
      return value ?? null;
    }

    if (typeof value === 'string') {
      return value.length > MAX_STRING
        ? `${value.slice(0, MAX_STRING)}...`
        : value;
    }

    if (typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }

    if (value instanceof Date) {
      return value.toISOString();
    }

    if (typeof value === 'bigint') {
      return value.toString();
    }

    if (depth >= MAX_DEPTH) {
      return '[depth limit]';
    }

    if (Array.isArray(value)) {
      return value
        .slice(0, 200)
        .map((entry: unknown) => this.redact(entry, extra, depth + 1));
    }

    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};

      for (const [key, entry] of Object.entries(
        value as Record<string, unknown>,
      )) {
        out[key] =
          DEFAULT_REDACT.test(key) || extra.has(key.toLowerCase())
            ? '[redacted]'
            : this.redact(entry, extra, depth + 1);
      }

      return out;
    }

    return null;
  }

  /* ------------------------------ read ------------------------------- */

  private applyFilters(q: Knex.QueryBuilder, query: AuditSearchQuery): void {
    if (query.from) assertRealDate(query.from, 'from');
    if (query.to) assertRealDate(query.to, 'to');
    if (query.actor_user_id) void q.where('actor_user_id', query.actor_user_id);
    if (query.module) void q.where('module', query.module.toUpperCase());
    if (query.action) {
      void q.where('action', 'like', `${escapeLike(query.action)}%`);
    }
    if (query.entity_type) void q.where('entity_type', query.entity_type);
    if (query.entity_id) void q.where('entity_id', query.entity_id);
    if (query.branch_id) void q.where('branch_id', query.branch_id);
    if (query.severity) void q.where('severity', query.severity);
    if (query.from) void q.where('occurred_at', '>=', query.from);
    if (query.to) void q.where('occurred_at', '<', `${query.to}T23:59:59.999Z`);
    if (query.q) {
      const like = `%${escapeLike(query.q)}%`;

      void q.where((b) => {
        void b
          .where('action', 'ilike', like)
          .orWhere('entity_type', 'ilike', like)
          .orWhere('entity_id', 'ilike', like)
          .orWhere('actor_name', 'ilike', like);
      });
    }
  }

  async search(query: AuditSearchQuery): Promise<AuditSearchResult> {
    const build = (): Knex.QueryBuilder => {
      const q = this.databaseService
        .getConnection()('aud_events')
        .withSchema(APP);

      this.applyFilters(q, query);

      return q;
    };

    const [items, count] = await Promise.all([
      build()
        .select<AuditLogRow[]>('*')
        .orderBy('occurred_at', 'desc')
        .limit(query.limit)
        .offset((query.page - 1) * query.limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return {
      items,
      total: Number(count?.count ?? 0),
      page: query.page,
      limit: query.limit,
    };
  }

  async findById(id: string): Promise<AuditLogRow | undefined> {
    const row = await this.databaseService
      .getConnection()('aud_events')
      .withSchema(APP)
      .where({ id })
      .select<AuditLogRow[]>('*')
      .first();

    return row;
  }

  async exportCsv(
    query: AuditSearchQuery,
  ): Promise<{ data: Buffer; rows: number }> {
    const q = this.databaseService
      .getConnection()('aud_events')
      .withSchema(APP);

    this.applyFilters(q, query);

    const rows = await q
      .select<AuditLogRow[]>('*')
      .orderBy('occurred_at', 'desc')
      .limit(10000);
    const body: CsvValue[][] = rows.map((row) => [
      row.occurred_at,
      row.module,
      row.action,
      row.entity_type,
      row.entity_id,
      row.actor_name,
      row.actor_user_id,
      row.branch_id,
      row.severity,
      row.ip,
      row.before_data === null ? '' : JSON.stringify(row.before_data),
      row.after_data === null ? '' : JSON.stringify(row.after_data),
      row.details === null ? '' : JSON.stringify(row.details),
    ]);

    return {
      data: buildCsv(
        [
          'occurred_at',
          'module',
          'action',
          'entity_type',
          'entity_id',
          'actor_name',
          'actor_user_id',
          'branch_id',
          'severity',
          'ip',
          'before',
          'after',
          'details',
        ],
        body,
      ),
      rows: rows.length,
    };
  }

  /* ----------------------------- settings ---------------------------- */

  async getSettings(): Promise<AuditSettingsRow> {
    const now = Date.now();

    if (this.settingsCache && now - this.settingsCache.at < SETTINGS_TTL_MS) {
      return this.settingsCache.row;
    }

    const row = await this.databaseService
      .getConnection()('aud_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<AuditSettingsRow[]>('*')
      .first();
    const value: AuditSettingsRow = row ?? {
      id: 1,
      retention_days: 730,
      log_sensitive_reads: true,
      extra_redact_keys: [],
      last_purge_at: null,
      updated_at: null,
      updated_by: null,
    };

    this.settingsCache = { at: now, row: value };

    return value;
  }

  async updateSettings(
    patch: {
      retention_days?: number;
      log_sensitive_reads?: boolean;
      extra_redact_keys?: string[];
    },
    userId: string,
  ): Promise<{ before: AuditSettingsRow; after: AuditSettingsRow }> {
    const before = await this.getSettings();
    const update: Record<string, unknown> = {
      updated_at: new Date(),
      updated_by: userId,
    };

    if (patch.retention_days !== undefined)
      update.retention_days = patch.retention_days;
    if (patch.log_sensitive_reads !== undefined) {
      update.log_sensitive_reads = patch.log_sensitive_reads;
    }
    if (patch.extra_redact_keys !== undefined) {
      update.extra_redact_keys = patch.extra_redact_keys.map((key) =>
        key.toLowerCase(),
      );
    }

    await this.databaseService
      .getConnection()('aud_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .update(update);

    this.settingsCache = null;

    return { before, after: await this.getSettings() };
  }

  /* ------------------------------ purge ------------------------------ */

  /* the only way rows leave the log: older than the retention policy */
  async purgeExpired(): Promise<{
    aud_events: number;
    sys_audit_events: number;
  }> {
    const settings = await this.getSettings();
    const db = this.databaseService.getConnection();

    const result = await db.transaction(async (trx) => {
      await trx.raw("SELECT set_config('app.aud_purge', 'on', true)");

      const a: { rowCount: number | null } = await trx.raw(
        `DELETE FROM ${APP}.aud_events WHERE occurred_at < now() - (?::int * interval '1 day')`,
        [settings.retention_days],
      );
      const s: { rowCount: number | null } = await trx.raw(
        `DELETE FROM ${APP}.sys_audit_events WHERE occurred_at < now() - (?::int * interval '1 day')`,
        [settings.retention_days],
      );

      await trx('aud_settings').withSchema(APP).where({ id: 1 }).update({
        last_purge_at: new Date(),
      });

      return { aud_events: a.rowCount ?? 0, sys_audit_events: s.rowCount ?? 0 };
    });

    this.settingsCache = null;

    return result;
  }
}
