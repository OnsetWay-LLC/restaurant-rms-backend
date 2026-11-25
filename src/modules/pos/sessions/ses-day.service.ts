import {
  ConflictException,
  ForbiddenException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';

import type {
  CloseBusinessDayDto,
  ListBusinessDaysQueryDto,
} from './dto/ses-day.dto';
import { audit } from './ses-common';

const APP = 'app';

export interface BusinessDayRow {
  id: string;
  branch_id: string;
  business_date: string;
  status: string;
  total_shifts_included: number;
  total_net_sales: string;
  total_approved_variance: string;
  late_close: boolean;
  closed_by: string;
  closed_at: Date;
}

/* FR-SES-010 — End of Day. */
@Injectable()
export class SesDayService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly restaurant: RestaurantService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async close(
    dto: CloseBusinessDayDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<BusinessDayRow> {
    assertBranchInScope(scope, dto.branch_id);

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

    const profile = await this.restaurant.getProfile();
    const check = await this.db()
      .raw<{ rows: { valid: boolean; future: boolean }[] }>(
        `SELECT (to_char(?::date, 'YYYY-MM-DD') = ?) AS valid,
              (?::date > (now() AT TIME ZONE ?)::date) AS future`,
        [
          dto.business_date,
          dto.business_date,
          dto.business_date,
          profile.timezone,
        ],
      )
      .catch(() => ({ rows: [{ valid: false, future: false }] }));

    if (!check.rows[0].valid || check.rows[0].future) {
      throw new UnprocessableEntityException({
        code: 'SES_BUSINESS_DATE_INVALID',
        message: 'The business date is not a valid past or current date.',
      });
    }

    return this.db().transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
        `ses_day:${dto.branch_id}:${dto.business_date}`,
      ]);

      const existing = await trx('ses_business_days')
        .withSchema(APP)
        .where({ branch_id: dto.branch_id, business_date: dto.business_date })
        .select<BusinessDayRow[]>('*')
        .first();

      if (existing) {
        throw new ConflictException({
          code: 'SES_BUSINESS_DAY_ALREADY_CLOSED',
          message: 'This business day is already closed.',
          business_day: existing,
        });
      }

      const openShifts = await trx('ses_shifts')
        .withSchema(APP)
        .where({
          branch_id: dto.branch_id,
          business_date: dto.business_date,
          status: 'open',
        })
        .select<{ id: string; terminal_id: string; opened_by: string }[]>(
          'id',
          'terminal_id',
          'opened_by',
        );

      if (openShifts.length > 0) {
        throw new ConflictException({
          code: 'SES_SHIFT_STILL_OPEN',
          message: 'Close all work periods of the day first.',
          open_shifts: openShifts,
        });
      }

      /* an older day closed after a later one: needs the extra permission */
      const later = await trx('ses_business_days')
        .withSchema(APP)
        .where({ branch_id: dto.branch_id })
        .where('business_date', '>', dto.business_date)
        .select<{ id: string }[]>('id')
        .first();

      const lateClose = Boolean(later);

      if (
        lateClose &&
        !hasPermissionForBranch(
          user.authorization.assignments,
          'ses.business-day.approve',
          dto.branch_id,
        )
      ) {
        throw new ForbiddenException({
          code: 'SES_LATE_CLOSE_REQUIRES_APPROVAL',
          message:
            'Closing an older day after a later one needs approval permission.',
        });
      }

      const strayOrders = await trx('pos_orders')
        .withSchema(APP)
        .where({ branch_id: dto.branch_id, business_date: dto.business_date })
        .whereIn('status', [
          'draft',
          'confirmed',
          'in_kitchen',
          'ready',
          'served',
          'parked',
        ])
        .select<{ id: string; daily_no: number; status: string }[]>(
          'id',
          'daily_no',
          'status',
        );

      if (strayOrders.length > 0) {
        throw new ConflictException({
          code: 'SES_OPEN_ORDERS_EXIST',
          message: 'Settle or cancel the open orders of the day first.',
          open_orders: strayOrders,
        });
      }

      const sales = await trx.raw<{ rows: { net: string }[] }>(
        `SELECT (COALESCE((SELECT sum(i.grand_total) FROM ${APP}.pos_invoices i
                            WHERE i.branch_id = ? AND i.business_date = ?), 0)
               - COALESCE((SELECT sum(r.amount) FROM ${APP}.pos_refunds r
                            WHERE r.branch_id = ? AND r.business_date = ?
                              AND r.status = 'completed'), 0))::text AS net`,
        [dto.branch_id, dto.business_date, dto.branch_id, dto.business_date],
      );

      const totals = await trx.raw<{
        rows: { shifts: string; variance: string }[];
      }>(
        `SELECT (SELECT count(*) FROM ${APP}.ses_shifts s
                  WHERE s.branch_id = ? AND s.business_date = ?)::text AS shifts,
                COALESCE((SELECT sum(v.variance_amount)
                            FROM ${APP}.ses_variances v
                            JOIN ${APP}.ses_cash_sessions cs ON cs.id = v.cash_session_id
                            JOIN ${APP}.ses_shifts s ON s.id = cs.shift_id
                           WHERE s.branch_id = ? AND s.business_date = ?), 0)::text AS variance`,
        [dto.branch_id, dto.business_date, dto.branch_id, dto.business_date],
      );

      const [row] = await trx('ses_business_days')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id,
          business_date: dto.business_date,
          total_shifts_included: Number(totals.rows[0].shifts),
          /* invoices issued minus completed refunds (bill totals) */
          total_net_sales: sales.rows[0].net,
          total_approved_variance: totals.rows[0].variance,
          late_close: lateClose,
          closed_by: user.claims.sub,
        })
        .returning<BusinessDayRow[]>('*');

      await audit(trx, {
        branchId: dto.branch_id,
        entityType: 'business_day',
        entityId: row.id,
        eventType: lateClose ? 'ses.day.closed_late' : 'ses.day.closed',
        details: {
          business_date: dto.business_date,
          shifts: row.total_shifts_included,
        },
        actorUserId: user.claims.sub,
      });

      return row;
    });
  }

  async list(query: ListBusinessDaysQueryDto, scope: DataScope) {
    const q = this.db()('ses_business_days').withSchema(APP);

    if (query.branch_id) q.where('branch_id', query.branch_id);
    if (query.from) q.where('business_date', '>=', query.from);
    if (query.to) q.where('business_date', '<=', query.to);
    applyBranchScope(q, 'branch_id', scope);

    const items = await q
      .select<BusinessDayRow[]>('*')
      .orderBy('business_date', 'desc')
      .limit(200);

    return { items };
  }
}
