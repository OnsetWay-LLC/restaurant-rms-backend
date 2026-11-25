import { ForbiddenException, Injectable, Logger } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';

import { APP, errorMessage } from './qr.constants';

/* where a visitor came from: the printed QR placement (?src=) or a table scan */
export const VISIT_SOURCES = [
  'door',
  'window',
  'social',
  'flyer',
  'table',
  'other',
] as const;

export type VisitSource = (typeof VISIT_SOURCES)[number];

export interface VisitRow {
  day: string;
  src: string;
  visits: number;
}

/*
 * Q1 - "where did the visitors come from" report for the public menu QR.
 * One counter row per branch + day + source (no personal data, no IP).
 */
@Injectable()
export class QrVisitsService {
  private readonly logger = new Logger(QrVisitsService.name);

  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* never throws: a counter problem must not break the menu */
  async record(branchId: string, src: string): Promise<void> {
    try {
      await this.db().raw(
        `INSERT INTO ${APP}.qr_menu_visits (branch_id, day, src, visits)
         VALUES (?, CURRENT_DATE, ?, 1)
         ON CONFLICT (branch_id, day, src)
         DO UPDATE SET visits = ${APP}.qr_menu_visits.visits + 1`,
        [branchId, src],
      );
    } catch (error) {
      this.logger.warn(`menu visit not counted: ${errorMessage(error)}`);
    }
  }

  /* the staff report: permission pos.qr.report in the branch, default last 30 days */
  async reportForStaff(
    branchId: string,
    from: string | undefined,
    to: string | undefined,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, branchId);

    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        'pos.qr.report',
        branchId,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot see QR reports in this branch.',
      });
    }

    const today = new Date();
    const start = new Date(today.getTime() - 30 * 86_400_000);

    return this.report(
      branchId,
      from ?? start.toISOString().slice(0, 10),
      to ?? today.toISOString().slice(0, 10),
    );
  }

  async report(branchId: string, from: string, to: string) {
    const result = await this.db().raw<{ rows: VisitRow[] }>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, src, visits::int AS visits
         FROM ${APP}.qr_menu_visits
        WHERE branch_id = ? AND day >= ?::date AND day <= ?::date
        ORDER BY day, src`,
      [branchId, from, to],
    );
    const rows = result.rows;
    const totals = new Map<string, number>();

    for (const row of rows) {
      totals.set(row.src, (totals.get(row.src) ?? 0) + Number(row.visits));
    }

    return {
      branch_id: branchId,
      from,
      to,
      by_source: [...totals.entries()].map(([src, visits]) => ({
        src,
        visits,
      })),
      by_day: rows.map((r) => ({ ...r, visits: Number(r.visits) })),
    };
  }
}
