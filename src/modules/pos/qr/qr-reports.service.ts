import {
  ForbiddenException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';

import type { QrReportQueryDto } from './dto/qr-report.dto';
import { APP } from './qr.constants';

const DEFAULT_TZ = 'Asia/Amman';

export interface Range {
  branch: string;
  from: string;
  to: string;
  tz: string;
}

const rate = (part: number, total: number): number =>
  total === 0 ? 0 : Math.round((part / total) * 10000) / 10000;

/*
 * F12 - QR reports: response time per waiter and branch, call-the-waiter vs
 * direct orders, draft abandonment (opened, never sent) and the peak hours.
 * Days and hours are cut in the requested time zone (default Asia/Amman).
 */
@Injectable()
export class QrReportsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private async range(
    query: QrReportQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<Range> {
    assertBranchInScope(scope, query.branch_id);

    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        'pos.qr.report',
        query.branch_id,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot view QR reports in this branch.',
      });
    }

    const tz = query.tz ?? DEFAULT_TZ;
    const known = await this.db()('pg_timezone_names')
      .withSchema('pg_catalog')
      .where({ name: tz })
      .select<{ name: string }[]>('name')
      .first();

    if (!known) {
      throw new UnprocessableEntityException({
        code: 'QR_BAD_TIMEZONE',
        message: 'The time zone is not a known IANA name.',
      });
    }

    const today = new Date().toISOString().slice(0, 10);
    const monthAgo = new Date(Date.now() - 30 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const from = query.from?.slice(0, 10) ?? monthAgo;
    const to = query.to?.slice(0, 10) ?? today;

    if (from > to) {
      throw new UnprocessableEntityException({
        code: 'QR_BAD_RANGE',
        message: 'from must not be after to.',
      });
    }

    return { branch: query.branch_id, from, to, tz };
  }

  private async rows<T>(sql: string, range: Range): Promise<T[]> {
    const result = await this.db().raw<{ rows: T[] }>(sql, { ...range });

    return result.rows;
  }

  /* ---------- response times ---------- */

  private async responseTimes(range: Range) {
    const where = `r.branch_id = :branch
      AND CAST((r.created_at AT TIME ZONE :tz) AS date) BETWEEN CAST(:from AS date) AND CAST(:to AS date)`;
    const [branch] = await this.rows<{
      total: number;
      answered: number;
      escalated: number;
      avg_seconds: number | null;
      max_seconds: number | null;
    }>(
      `SELECT CAST(COUNT(*) AS int) AS total,
              CAST(COUNT(r.response_seconds) AS int) AS answered,
              CAST(COUNT(*) FILTER (WHERE r.is_red) AS int) AS escalated,
              CAST(ROUND(AVG(r.response_seconds)) AS int) AS avg_seconds,
              MAX(r.response_seconds) AS max_seconds
         FROM ${APP}.qr_service_requests r
        WHERE ${where}`,
      range,
    );
    const waiters = await this.rows<{
      user_id: string;
      full_name: string;
      answered: number;
      avg_seconds: number;
      max_seconds: number;
    }>(
      `SELECT r.acknowledged_by AS user_id,
              u.full_name AS full_name,
              CAST(COUNT(*) AS int) AS answered,
              CAST(ROUND(AVG(r.response_seconds)) AS int) AS avg_seconds,
              MAX(r.response_seconds) AS max_seconds
         FROM ${APP}.qr_service_requests r
         JOIN ${APP}.sec_users u ON u.id = r.acknowledged_by
        WHERE ${where} AND r.response_seconds IS NOT NULL
        GROUP BY r.acknowledged_by, u.full_name
        ORDER BY avg_seconds ASC`,
      range,
    );

    return { branch, waiters };
  }

  async responseTimesReport(
    query: QrReportQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const range = await this.range(query, user, scope);
    const data = await this.responseTimes(range);

    return {
      branch_id: range.branch,
      from: range.from,
      to: range.to,
      tz: range.tz,
      branch: {
        requests: data.branch.total,
        answered: data.branch.answered,
        escalated: data.branch.escalated,
        avg_response_seconds: data.branch.avg_seconds,
        max_response_seconds: data.branch.max_seconds,
      },
      waiters: data.waiters,
    };
  }

  /* ---------- peak hours ---------- */

  private async peakHours(range: Range) {
    const found = await this.rows<{
      hour: number;
      kind: string;
      count: number;
    }>(
      `SELECT CAST(EXTRACT(HOUR FROM (x.ts AT TIME ZONE :tz)) AS int) AS hour,
              x.kind AS kind,
              CAST(COUNT(*) AS int) AS count
         FROM (
           SELECT r.created_at AS ts, 'request' AS kind
             FROM ${APP}.qr_service_requests r
            WHERE r.branch_id = :branch
           UNION ALL
           SELECT d.submitted_at AS ts, 'order' AS kind
             FROM ${APP}.qr_order_drafts d
            WHERE d.branch_id = :branch AND d.submitted_at IS NOT NULL
         ) x
        WHERE CAST((x.ts AT TIME ZONE :tz) AS date) BETWEEN CAST(:from AS date) AND CAST(:to AS date)
        GROUP BY 1, 2`,
      range,
    );

    return Array.from({ length: 24 }, (_, hour) => {
      const requests = found.find(
        (f) => f.hour === hour && f.kind === 'request',
      );
      const orders = found.find((f) => f.hour === hour && f.kind === 'order');

      return {
        hour,
        requests: requests?.count ?? 0,
        orders: orders?.count ?? 0,
        total: (requests?.count ?? 0) + (orders?.count ?? 0),
      };
    });
  }

  async peakHoursReport(
    query: QrReportQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const range = await this.range(query, user, scope);

    return {
      branch_id: range.branch,
      from: range.from,
      to: range.to,
      tz: range.tz,
      hours: await this.peakHours(range),
    };
  }

  /* ---------- summary ---------- */

  async summary(
    query: QrReportQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const range = await this.range(query, user, scope);
    const byType = await this.rows<{ type: string; count: number }>(
      `SELECT r.type AS type, CAST(COUNT(*) AS int) AS count
         FROM ${APP}.qr_service_requests r
        WHERE r.branch_id = :branch
          AND CAST((r.created_at AT TIME ZONE :tz) AS date) BETWEEN CAST(:from AS date) AND CAST(:to AS date)
        GROUP BY r.type`,
      range,
    );
    const [drafts] = await this.rows<{
      total: number;
      abandoned: number;
      sent: number;
      direct_orders: number;
      assisted_orders: number;
      converted: number;
      rejected: number;
    }>(
      `SELECT CAST(COUNT(*) AS int) AS total,
              CAST(COUNT(*) FILTER (WHERE d.status = 'abandoned') AS int) AS abandoned,
              CAST(COUNT(*) FILTER (WHERE d.submitted_at IS NOT NULL) AS int) AS sent,
              CAST(COUNT(*) FILTER (WHERE d.submitted_at IS NOT NULL AND d.mode = 'direct') AS int) AS direct_orders,
              CAST(COUNT(*) FILTER (WHERE d.submitted_at IS NOT NULL AND d.mode = 'assisted') AS int) AS assisted_orders,
              CAST(COUNT(*) FILTER (WHERE d.status = 'converted') AS int) AS converted,
              CAST(COUNT(*) FILTER (WHERE d.status = 'rejected') AS int) AS rejected
         FROM ${APP}.qr_order_drafts d
        WHERE d.branch_id = :branch
          AND d.status <> 'open'
          AND CAST((d.created_at AT TIME ZONE :tz) AS date) BETWEEN CAST(:from AS date) AND CAST(:to AS date)
          AND (d.submitted_at IS NOT NULL
               OR EXISTS (SELECT 1 FROM ${APP}.qr_order_draft_items i WHERE i.draft_id = d.id))`,
      range,
    );
    const times = await this.responseTimes(range);
    const counts: Record<string, number> = {};

    for (const row of byType) counts[row.type] = row.count;

    return {
      branch_id: range.branch,
      from: range.from,
      to: range.to,
      tz: range.tz,
      requests: {
        total: times.branch.total,
        by_type: counts,
        call_waiter_count: counts.call_waiter ?? 0,
        answered: times.branch.answered,
        escalated: times.branch.escalated,
        avg_response_seconds: times.branch.avg_seconds,
        max_response_seconds: times.branch.max_seconds,
      },
      orders: {
        drafts_opened: drafts.total,
        sent_to_waiter_or_kitchen: drafts.sent,
        direct_orders_count: drafts.direct_orders,
        assisted_orders_count: drafts.assisted_orders,
        converted: drafts.converted,
        rejected: drafts.rejected,
        abandoned: drafts.abandoned,
        abandonment_rate: rate(drafts.abandoned, drafts.total),
      },
      waiters: times.waiters,
      peak_hours: await this.peakHours(range),
    };
  }
}
