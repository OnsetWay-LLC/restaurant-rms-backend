import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';

import type {
  ClosePeriodDto,
  CreatePeriodDto,
  ListLockedExceptionsQueryDto,
  ListPeriodsQueryDto,
  ReopenPeriodDto,
  ResolveLockedExceptionDto,
} from './dto/ses-period.dto';
import { audit } from './ses-common';

const APP = 'app';

export interface PeriodRow {
  id: string;
  branch_id: string | null;
  period_type: string;
  name: string;
  start_date: string;
  end_date: string;
  status: string;
  acc_period_id: string | null;
  closed_by: string | null;
  closed_at: Date | null;
  reopened_by: string | null;
  reopened_at: Date | null;
  reopen_reason: string | null;
  reopen_count: number;
  created_by: string;
  created_at: Date;
}

export interface LockedExceptionRow {
  id: string;
  branch_id: string;
  period_id: string;
  attempted_entity: string;
  client_generated_id: string | null;
  business_date: string;
  attempted_payload: unknown;
  attempted_by: string | null;
  blocked_at: Date;
  status: string;
  resolved_by: string | null;
  resolved_at: Date | null;
  resolution_note: string | null;
}

export interface UnclosedDayRow {
  branch_id: string;
  business_date: string;
  shifts: string;
}

/*
 * FR-SES-011 / 012 / 013 — operating periods.
 * A period groups business days of one branch (or all branches) and, once
 * closed, locks every SES write dated inside it (ses-period-guard.ts).
 * Reopening is exceptional (ses.period.approve + a reason of 20+ chars) and
 * never touches the accounting period (BR-SES-12).
 */
@Injectable()
export class SesPeriodsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly restaurant: RestaurantService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async create(
    dto: CreatePeriodDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<PeriodRow> {
    assertBranchInScope(scope, dto.branch_id ?? null);

    if (dto.end_date < dto.start_date) {
      throw new UnprocessableEntityException({
        code: 'SES_PERIOD_RANGE_INVALID',
        message: 'end_date cannot be before start_date.',
      });
    }

    const valid = await this.db()
      .raw<{ rows: { ok: boolean }[] }>(
        `SELECT (to_char(?::date, 'YYYY-MM-DD') = ? AND to_char(?::date, 'YYYY-MM-DD') = ?) AS ok`,
        [dto.start_date, dto.start_date, dto.end_date, dto.end_date],
      )
      .catch(() => ({ rows: [{ ok: false }] }));

    if (!valid.rows[0]?.ok) {
      throw new UnprocessableEntityException({
        code: 'SES_PERIOD_RANGE_INVALID',
        message: 'The dates are not valid calendar dates.',
      });
    }

    if (dto.branch_id) {
      const branch = await this.db()('branches')
        .withSchema(APP)
        .where({ id: dto.branch_id })
        .select<{ id: string }[]>('id')
        .first();

      if (!branch) {
        throw new UnprocessableEntityException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Branch was not found.',
        });
      }
    }

    return this.db().transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
        'ses_period:create',
      ]);

      const overlap = await trx('ses_periods')
        .withSchema(APP)
        .where('start_date', '<=', dto.end_date)
        .where('end_date', '>=', dto.start_date)
        .where((builder) => {
          void builder.whereNull('branch_id');

          if (dto.branch_id) {
            void builder.orWhere('branch_id', dto.branch_id);
          } else {
            void builder.orWhereNotNull('branch_id');
          }
        })
        .select<{ id: string; name: string }[]>('id', 'name')
        .first();

      if (overlap) {
        throw new UnprocessableEntityException({
          code: 'SES_PERIOD_RANGE_OVERLAP',
          message: `The range overlaps the period "${overlap.name}".`,
          period_id: overlap.id,
        });
      }

      const [row] = await trx('ses_periods')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id ?? null,
          period_type: dto.period_type,
          name:
            dto.name?.trim() ||
            `${dto.period_type} ${dto.start_date} - ${dto.end_date}`,
          start_date: dto.start_date,
          end_date: dto.end_date,
          created_by: user.claims.sub,
        })
        .returning<PeriodRow[]>('*');

      await audit(trx, {
        branchId: dto.branch_id ?? null,
        entityType: 'period',
        entityId: row.id,
        eventType: 'ses.period.created',
        details: { start_date: dto.start_date, end_date: dto.end_date },
        actorUserId: user.claims.sub,
      });

      return row;
    });
  }

  async list(
    query: ListPeriodsQueryDto,
    scope: DataScope,
  ): Promise<{ items: PeriodRow[] }> {
    const q = this.db()('ses_periods').withSchema(APP);

    if (query.branch_id) {
      void q.where((builder) => {
        void builder
          .where('branch_id', query.branch_id as string)
          .orWhereNull('branch_id');
      });
    }

    if (query.status) void q.where('status', query.status);

    applyBranchScope(q, 'branch_id', scope);

    const items = await q
      .select<PeriodRow[]>('*')
      .orderBy('start_date', 'desc')
      .limit(200);

    return { items };
  }

  async get(id: string, scope: DataScope): Promise<PeriodRow> {
    const row = await this.requirePeriod(this.db(), id);

    assertBranchInScope(scope, row.branch_id);

    return row;
  }

  /*
   * Progress for the close wizard: what still blocks the close.
   */
  async readiness(
    id: string,
    scope: DataScope,
  ): Promise<{
    period: PeriodRow;
    ready: boolean;
    unclosed_days: UnclosedDayRow[];
    unresolved_variances: number;
    period_ended: boolean;
  }> {
    const period = await this.get(id, scope);
    const checks = await this.runChecks(this.db(), period);

    return {
      period,
      ready:
        checks.unclosed.length === 0 && checks.variances === 0 && checks.ended,
      unclosed_days: checks.unclosed,
      unresolved_variances: checks.variances,
      period_ended: checks.ended,
    };
  }

  async close(
    id: string,
    dto: ClosePeriodDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<PeriodRow> {
    return this.db().transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
        `ses_period:${id}`,
      ]);

      const period = await this.requirePeriod(trx, id);

      assertBranchInScope(scope, period.branch_id);

      if (period.status === 'closed') {
        throw new ConflictException({
          code: 'SES_PERIOD_ALREADY_CLOSED',
          message: 'This period is already closed.',
          period,
        });
      }

      const checks = await this.runChecks(trx, period);

      if (!checks.ended) {
        throw new UnprocessableEntityException({
          code: 'SES_PERIOD_NOT_ENDED',
          message: 'The period has not ended yet.',
        });
      }

      if (checks.unclosed.length > 0) {
        throw new UnprocessableEntityException({
          code: 'SES_PERIOD_INCOMPLETE_DAYS',
          message: 'Close every business day of the period first.',
          unclosed_days: checks.unclosed,
        });
      }

      if (checks.variances > 0) {
        throw new UnprocessableEntityException({
          code: 'SES_VARIANCE_UNRESOLVED',
          message: 'There are cash variances waiting for approval.',
          unresolved_variances: checks.variances,
        });
      }

      const [row] = await trx('ses_periods')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'closed',
          acc_period_id: dto.acc_period_id ?? period.acc_period_id,
          closed_by: user.claims.sub,
          closed_at: trx.fn.now(),
          updated_at: trx.fn.now(),
        })
        .returning<PeriodRow[]>('*');

      await audit(trx, {
        branchId: period.branch_id,
        entityType: 'period',
        entityId: id,
        eventType: 'ses.period.closed',
        details: {
          start_date: period.start_date,
          end_date: period.end_date,
          acc_period_id: row.acc_period_id,
        },
        actorUserId: user.claims.sub,
      });

      return row;
    });
  }

  async reopen(
    id: string,
    dto: ReopenPeriodDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<PeriodRow & { warnings: string[] }> {
    return this.db().transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
        `ses_period:${id}`,
      ]);

      const period = await this.requirePeriod(trx, id);

      assertBranchInScope(scope, period.branch_id);

      if (period.status !== 'closed') {
        throw new ConflictException({
          code: 'SES_PERIOD_NOT_CLOSED',
          message: 'Only a closed period can be reopened.',
          status: period.status,
        });
      }

      const warnings: string[] = [
        'ACC_PERIOD_NOT_REOPENED: reopening this period does not reopen the accounting period; do that separately in ACC.',
      ];

      const later = await trx('ses_periods')
        .withSchema(APP)
        .where({ status: 'closed' })
        .where('start_date', '>', period.end_date)
        .where((builder) => {
          void builder.whereNull('branch_id');

          if (period.branch_id) {
            void builder.orWhere('branch_id', period.branch_id);
          } else {
            void builder.orWhereNotNull('branch_id');
          }
        })
        .select<{ id: string }[]>('id')
        .first();

      if (later) {
        warnings.push(
          'LATER_PERIOD_CLOSED: a later period is already closed; reports may become inconsistent.',
        );
      }

      const recent = await trx('ses_audit_events')
        .withSchema(APP)
        .where({
          entity_type: 'period',
          entity_id: id,
          event_type: 'ses.period.reopened',
        })
        .whereRaw(`created_at > now() - interval '30 days'`)
        .count<{ count: string }[]>('id as count');
      const frequent = Number(recent[0]?.count ?? 0) >= 2;

      const [row] = await trx('ses_periods')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'reopened',
          reopened_by: user.claims.sub,
          reopened_at: trx.fn.now(),
          reopen_reason: dto.reason.trim(),
          reopen_count: period.reopen_count + 1,
          updated_at: trx.fn.now(),
        })
        .returning<PeriodRow[]>('*');

      await audit(trx, {
        branchId: period.branch_id,
        entityType: 'period',
        entityId: id,
        eventType: 'ses.period.reopened',
        details: { reason: dto.reason.trim(), frequent_reopen: frequent },
        actorUserId: user.claims.sub,
      });

      return { ...row, warnings };
    });
  }

  /* --------------------------- locked exceptions ------------------- */

  async listExceptions(
    query: ListLockedExceptionsQueryDto,
    scope: DataScope,
  ): Promise<{ items: LockedExceptionRow[] }> {
    const q = this.db()('ses_sync_locked_exceptions').withSchema(APP);

    if (query.branch_id) void q.where('branch_id', query.branch_id);
    if (query.status) void q.where('status', query.status);

    applyBranchScope(q, 'branch_id', scope);

    const items = await q
      .select<LockedExceptionRow[]>('*')
      .orderBy('blocked_at', 'desc')
      .limit(200);

    return { items };
  }

  async resolveException(
    id: string,
    dto: ResolveLockedExceptionDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<LockedExceptionRow> {
    const row = await this.db()('ses_sync_locked_exceptions')
      .withSchema(APP)
      .where({ id })
      .select<LockedExceptionRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'SES_LOCKED_EXCEPTION_NOT_FOUND',
        message: 'The memo was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    if (row.status === 'resolved') {
      throw new ConflictException({
        code: 'SES_LOCKED_EXCEPTION_RESOLVED',
        message: 'The memo is already resolved.',
      });
    }

    const [updated] = await this.db()('ses_sync_locked_exceptions')
      .withSchema(APP)
      .where({ id })
      .update({
        status: 'resolved',
        resolved_by: user.claims.sub,
        resolved_at: this.db().fn.now(),
        resolution_note: dto.resolution_note.trim(),
      })
      .returning<LockedExceptionRow[]>('*');

    return updated;
  }

  /* ----------------------------- helpers --------------------------- */

  private async requirePeriod(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<PeriodRow> {
    const row = await db('ses_periods')
      .withSchema(APP)
      .where({ id })
      .select<PeriodRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'SES_PERIOD_NOT_FOUND',
        message: 'Operating period was not found.',
      });
    }

    return row;
  }

  /*
   * BR-SES-10: every business day with work periods inside the range must
   * be closed. Also: no flagged variance left, and the period has ended.
   */
  private async runChecks(
    db: Knex | Knex.Transaction,
    period: PeriodRow,
  ): Promise<{
    unclosed: UnclosedDayRow[];
    variances: number;
    ended: boolean;
  }> {
    const branchFilter = period.branch_id ? 'AND s.branch_id = ?' : '';
    const branchArgs = period.branch_id ? [period.branch_id] : [];

    const unclosed = await db.raw<{ rows: UnclosedDayRow[] }>(
      `SELECT s.branch_id, s.business_date::text AS business_date,
              count(*)::text AS shifts
         FROM ${APP}.ses_shifts s
        WHERE s.business_date BETWEEN ?::date AND ?::date
          ${branchFilter}
          AND NOT EXISTS (
            SELECT 1 FROM ${APP}.ses_business_days d
             WHERE d.branch_id = s.branch_id
               AND d.business_date = s.business_date
               AND d.status = 'closed')
        GROUP BY s.branch_id, s.business_date
        ORDER BY s.business_date, s.branch_id`,
      [period.start_date, period.end_date, ...branchArgs],
    );

    const variances = await db.raw<{ rows: { n: string }[] }>(
      `SELECT count(*)::text AS n
         FROM ${APP}.ses_variances v
         JOIN ${APP}.ses_cash_sessions c ON c.id = v.cash_session_id
         JOIN ${APP}.ses_shifts s ON s.id = c.shift_id
        WHERE v.variance_status = 'flagged'
          AND s.business_date BETWEEN ?::date AND ?::date
          ${branchFilter}`,
      [period.start_date, period.end_date, ...branchArgs],
    );

    const profile = await this.restaurant.getProfile();
    const today = await db.raw<{ rows: { ended: boolean }[] }>(
      `SELECT (?::date < (now() AT TIME ZONE ?)::date) AS ended`,
      [period.end_date, profile.timezone],
    );

    return {
      unclosed: unclosed.rows,
      variances: Number(variances.rows[0]?.n ?? 0),
      ended: today.rows[0]?.ended ?? false,
    };
  }
}
