import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';

const APP = 'app';

/*
 * B14 — employee risk score, 0 to 100, over the last 30 days.
 *
 *   score = W_CANCEL_VOID * min(cancel_void_rate / CAP_CANCEL_VOID, 1)
 *         + W_DISCOUNT    * min(discount_pct      / CAP_DISCOUNT,    1)
 *         + W_COMP        * min(comp_pct          / CAP_COMP,        1)
 *         + W_VARIANCE    * min(variance_freq     / CAP_VARIANCE,    1)
 *
 * cancel_void_rate = (cancelled orders + voided lines) / (orders + lines)
 * discount_pct     = manual / promotion discounts / gross value of the lines
 * comp_pct         = comps / gross value of the lines
 * variance_freq    = closed cash sessions with a non-zero variance / closed
 *                    cash sessions
 * Each part saturates at its cap, so the weights are the most a part can
 * add and they sum to 100. Orders and lines are those the employee is
 * responsible for in the branch; sessions are those the employee cashiered.
 */
export const RISK_WINDOW_DAYS = 30;
export const W_CANCEL_VOID = 30;
export const W_DISCOUNT = 25;
export const W_COMP = 20;
export const W_VARIANCE = 25;
export const CAP_CANCEL_VOID = 0.15;
export const CAP_DISCOUNT = 0.2;
export const CAP_COMP = 0.05;
export const CAP_VARIANCE = 0.5;

const ratio = (part: number, whole: number): number =>
  whole > 0 ? part / whole : 0;
const part = (value: number, cap: number, weight: number): number =>
  Math.min(value / cap, 1) * weight;
const round = (value: number, places: number): number => {
  const f = 10 ** places;

  return Math.round(value * f) / f;
};

interface MetricsRow {
  orders: string;
  cancelled: string;
  lines: string;
  voided: string;
  gross: string;
  discounts: string;
  comps: string;
  sessions: string;
  variance_sessions: string;
}

@Injectable()
export class RiskService {
  constructor(private readonly databaseService: DatabaseService) {}

  async employee(
    userId: string,
    branchId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, branchId);

    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        'pos.risk.view',
        branchId,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot view employee risk in this branch.',
      });
    }

    const db = this.databaseService.getConnection();
    const employee = await db('sec_users')
      .withSchema(APP)
      .where({ id: userId })
      .select<{ id: string; full_name: string }[]>('id', 'full_name')
      .first();

    if (!employee) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'Employee was not found.',
      });
    }

    const result = await db.raw<{ rows: MetricsRow[] }>(
      `WITH o AS (
         SELECT id, status FROM ${APP}.pos_orders
          WHERE branch_id = ? AND responsible_user_id = ?
            AND created_at >= now() - (? || ' days')::interval
       ), l AS (
         SELECT l.status, l.quantity, l.unit_price, l.modifiers_total
           FROM ${APP}.pos_order_lines l JOIN o ON o.id = l.order_id
       ), s AS (
         SELECT v.variance_amount
           FROM ${APP}.ses_cash_sessions cs
           LEFT JOIN ${APP}.ses_variances v ON v.cash_session_id = cs.id
          WHERE cs.branch_id = ? AND cs.cashier_user_id = ?
            AND cs.status <> 'open'
            AND cs.opened_at >= now() - (? || ' days')::interval
       )
       SELECT
         (SELECT COUNT(*) FROM o)::text AS orders,
         (SELECT COUNT(*) FROM o WHERE status = 'cancelled')::text AS cancelled,
         (SELECT COUNT(*) FROM l WHERE status <> 'removed')::text AS lines,
         (SELECT COUNT(*) FROM l WHERE status = 'voided')::text AS voided,
         (SELECT COALESCE(SUM(quantity * (unit_price + modifiers_total)), 0)
            FROM l WHERE status = 'active')::text AS gross,
         (SELECT COALESCE(SUM(d.amount), 0) FROM ${APP}.pos_order_discounts d
            JOIN o ON o.id = d.order_id
           WHERE d.status = 'active' AND d.source IN ('manual','promotion'))::text AS discounts,
         (SELECT COALESCE(SUM(d.amount), 0) FROM ${APP}.pos_order_discounts d
            JOIN o ON o.id = d.order_id
           WHERE d.status = 'active' AND d.source = 'comp')::text AS comps,
         (SELECT COUNT(*) FROM s)::text AS sessions,
         (SELECT COUNT(*) FROM s WHERE variance_amount IS NOT NULL AND variance_amount <> 0)::text AS variance_sessions`,
      [
        branchId,
        userId,
        String(RISK_WINDOW_DAYS),
        branchId,
        userId,
        String(RISK_WINDOW_DAYS),
      ],
    );
    const m = result.rows[0];
    const orders = Number(m.orders);
    const lines = Number(m.lines);
    const cancelVoid = ratio(
      Number(m.cancelled) + Number(m.voided),
      orders + lines,
    );
    const gross = Number(m.gross);
    const discountPct = ratio(Number(m.discounts), gross);
    const compPct = ratio(Number(m.comps), gross);
    const varianceFreq = ratio(Number(m.variance_sessions), Number(m.sessions));
    const parts = {
      cancel_void: round(part(cancelVoid, CAP_CANCEL_VOID, W_CANCEL_VOID), 2),
      discount: round(part(discountPct, CAP_DISCOUNT, W_DISCOUNT), 2),
      comp: round(part(compPct, CAP_COMP, W_COMP), 2),
      cash_variance: round(part(varianceFreq, CAP_VARIANCE, W_VARIANCE), 2),
    };
    const score = round(
      parts.cancel_void + parts.discount + parts.comp + parts.cash_variance,
      1,
    );

    return {
      user_id: employee.id,
      full_name: employee.full_name,
      branch_id: branchId,
      window_days: RISK_WINDOW_DAYS,
      score,
      level: score >= 66 ? 'high' : score >= 33 ? 'medium' : 'low',
      parts,
      metrics: {
        orders,
        cancelled_orders: Number(m.cancelled),
        lines,
        voided_lines: Number(m.voided),
        cancel_void_rate: round(cancelVoid, 4),
        gross_sales: round(gross, 3),
        discount_pct: round(discountPct, 4),
        comp_pct: round(compPct, 4),
        closed_cash_sessions: Number(m.sessions),
        sessions_with_variance: Number(m.variance_sessions),
        variance_frequency: round(varianceFreq, 4),
      },
      formula: {
        weights: {
          cancel_void: W_CANCEL_VOID,
          discount: W_DISCOUNT,
          comp: W_COMP,
          cash_variance: W_VARIANCE,
        },
        caps: {
          cancel_void: CAP_CANCEL_VOID,
          discount: CAP_DISCOUNT,
          comp: CAP_COMP,
          cash_variance: CAP_VARIANCE,
        },
        levels: 'low < 33 <= medium < 66 <= high',
      },
    };
  }
}
