import { Injectable, Logger } from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';

import type {
  BouncedChequesQueryDto,
  ChequeReportQueryDto,
  DueChequesQueryDto,
} from './dto/gaps.dto';
import type { ChequeRow } from './orders.types';

const APP = 'app';

/* cheques still on their way to the bank */
const PENDING_STATUSES = ['received', 'pending_deposit', 'deposited'];

const DEFAULT_DUE_DAYS = 7;
export const DEFAULT_ALERT_DAYS = 3;

interface GroupRow {
  key: string | null;
  label: string | null;
  count: string;
  total: string;
}

/*
 * E5 — cheques that fall due soon or are overdue; E6 — cheque reports and
 * the bounced list; the daily alert for cheques due within
 * pos_branch_settings.cheque_alert_days.
 */
@Injectable()
export class ChequeReportsService {
  private readonly logger = new Logger(ChequeReportsService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly restaurant: RestaurantService,
    private readonly notifications: NotificationsService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private async today(): Promise<string> {
    const profile = await this.restaurant.getProfile();
    const result = await this.db().raw<{ rows: { d: string }[] }>(
      `SELECT (now() AT TIME ZONE ?)::date::text AS d`,
      [profile.timezone],
    );

    return result.rows[0].d;
  }

  private canView(user: AuthenticatedUserContext, branchId: string): boolean {
    return hasPermissionForBranch(
      user.authorization.assignments,
      'pos.cheque.view',
      branchId,
    );
  }

  async due(
    query: DueChequesQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const today = await this.today();
    const days = query.days ?? DEFAULT_DUE_DAYS;
    const q = this.db()('pos_cheques')
      .withSchema(APP)
      .whereIn('status', PENDING_STATUSES)
      .orderBy('due_date');

    applyBranchScope(q, 'branch_id', scope);

    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
      void q.where('branch_id', query.branch_id);
    }

    if (query.overdue) {
      void q.whereRaw('due_date < ?::date', [today]);
    } else {
      void q.whereRaw('due_date <= ?::date + ?::int', [today, days]);
    }

    const rows = await q.select<ChequeRow[]>('*');
    const items = rows
      .filter((r) => this.canView(user, r.branch_id))
      .map((r) => ({
        ...r,
        bucket: r.due_date < today ? 'overdue' : 'due_soon',
      }));

    return {
      today,
      days,
      overdue_only: query.overdue === true,
      overdue_count: items.filter((i) => i.bucket === 'overdue').length,
      due_soon_count: items.filter((i) => i.bucket === 'due_soon').length,
      total: items
        .reduce((s, i) => s.plus(i.amount), new Decimal(0))
        .toFixed(3),
      items,
    };
  }

  async report(query: ChequeReportQueryDto, scope: DataScope) {
    const q = this.db()('pos_cheques as c').withSchema(APP);

    applyBranchScope(q, 'c.branch_id', scope);

    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
      void q.where('c.branch_id', query.branch_id);
    }

    if (query.from) void q.where('c.due_date', '>=', query.from);
    if (query.to) void q.where('c.due_date', '<=', query.to);

    const sum = this.db().raw('SUM(c.amount)::numeric(18,3)::text AS total');
    const count = this.db().raw('COUNT(*)::text AS count');
    let rows: GroupRow[];

    if (query.group === 'status') {
      rows = await q
        .groupBy('c.status')
        .orderBy('c.status')
        .select<GroupRow[]>(
          this.db().raw('c.status AS key'),
          this.db().raw('c.status AS label'),
          count,
          sum,
        );
    } else if (query.group === 'due_date') {
      rows = await q
        .groupBy('c.due_date')
        .orderBy('c.due_date')
        .select<GroupRow[]>(
          this.db().raw('c.due_date::text AS key'),
          this.db().raw('c.due_date::text AS label'),
          count,
          sum,
        );
    } else if (query.group === 'customer') {
      rows = await q
        .leftJoin('crm_customers as cu', 'cu.id', 'c.customer_id')
        .groupBy('c.customer_id', 'cu.name')
        .orderBy('cu.name')
        .select<GroupRow[]>(
          this.db().raw('c.customer_id::text AS key'),
          this.db().raw('cu.name AS label'),
          count,
          sum,
        );
    } else {
      rows = await q
        .leftJoin('branches as b', 'b.id', 'c.branch_id')
        .groupBy('c.branch_id', 'b.name')
        .orderBy('b.name')
        .select<GroupRow[]>(
          this.db().raw('c.branch_id::text AS key'),
          this.db().raw('b.name AS label'),
          count,
          sum,
        );
    }

    return {
      group: query.group,
      from: query.from ?? null,
      to: query.to ?? null,
      items: rows.map((r) => ({
        key: r.key,
        label: r.label,
        count: Number(r.count),
        total: r.total,
      })),
      grand_total: rows
        .reduce((s, r) => s.plus(r.total), new Decimal(0))
        .toFixed(3),
    };
  }

  async bounced(
    query: BouncedChequesQueryDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const q = this.db()('pos_cheques as c')
      .withSchema(APP)
      .leftJoin('pos_customer_debts as d', 'd.cheque_id', 'c.id')
      .leftJoin('crm_customers as cu', 'cu.id', 'c.customer_id')
      .where('c.status', 'bounced')
      .orderBy('c.status_changed_at', 'desc');

    applyBranchScope(q, 'c.branch_id', scope);

    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
      void q.where('c.branch_id', query.branch_id);
    }

    const rows = await q.select<
      (ChequeRow & {
        customer_name: string | null;
        debt_status: string | null;
      })[]
    >('c.*', 'cu.name as customer_name', 'd.status as debt_status');

    return {
      items: rows.filter((r) => this.canView(user, r.branch_id)),
    };
  }

  /* ------------------------------ daily alert ---------------------- */

  /*
   * One notification per branch per day: cheques due within the branch's
   * alert window plus the overdue ones. Called by PosJobsService.
   */
  async sendDueAlerts(): Promise<void> {
    const today = await this.today();
    const branches = await this.db()('branches as b')
      .withSchema(APP)
      .leftJoin('pos_branch_settings as s', 's.branch_id', 'b.id')
      .where('b.status', 'active')
      .select<{ id: string; alert_days: number | null }[]>(
        'b.id',
        's.cheque_alert_days as alert_days',
      );

    for (const branch of branches) {
      const days = branch.alert_days ?? DEFAULT_ALERT_DAYS;
      const found = await this.db().raw<{
        rows: { due: string; overdue: string; total: string }[];
      }>(
        `SELECT COUNT(*) FILTER (WHERE due_date >= ?::date)::text AS due,
                COUNT(*) FILTER (WHERE due_date < ?::date)::text AS overdue,
                COALESCE(SUM(amount), 0)::numeric(18,3)::text AS total
           FROM ${APP}.pos_cheques
          WHERE branch_id = ? AND status IN ('received','pending_deposit','deposited')
            AND due_date <= ?::date + ?::int`,
        [today, today, branch.id, today, days],
      );
      const r = found.rows[0];

      if (Number(r.due) + Number(r.overdue) === 0) continue;

      await this.notifications.notifySafe({
        type: 'pos.cheque_due',
        params: {
          due_count: Number(r.due),
          overdue_count: Number(r.overdue),
          total: r.total,
          alert_days: days,
          date: today,
        },
        entity: {
          kind: 'pos_cheques_due',
          id: `${branch.id}:${today}`,
          label: today,
        },
        branchId: branch.id,
        recipients: {
          permissions: [{ code: 'pos.cheque.manage', branchId: branch.id }],
        },
        dedupeKey: `pos_cheque_due:${branch.id}:${today}`,
      });
    }

    this.logger.log(
      `Cheque due alerts checked for ${branches.length} branches`,
    );
  }
}
