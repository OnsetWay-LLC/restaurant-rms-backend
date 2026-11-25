import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type {
  CancelTipDistributionDto,
  CreateTipDistributionDto,
  ListTipDistributionsQueryDto,
  UpdateTipSettingsDto,
} from './dto/tip-distribution.dto';

const APP = 'app';

type Db = Knex | Knex.Transaction;
type Method = 'equal' | 'by_hours_worked' | 'by_role_weight';

export interface RoleWeight {
  position_id: string;
  weight_percent: number;
}

export interface TipSettings {
  branch_id: string;
  method: Method;
  include_service_charge: boolean;
  role_weights: RoleWeight[];
  is_default: boolean;
}

export interface TipPool {
  id: string;
  branch_id: string;
  period_start: string;
  period_end: string;
  period_month: string;
  method: Method;
  include_service_charge: boolean;
  tips_total: string;
  service_charge_total: string;
  pool_total: string;
  employees_count: number;
  status: 'draft' | 'approved' | 'cancelled';
  notes: string | null;
  created_by: string;
  created_at: Date;
  approved_by: string | null;
  approved_at: Date | null;
  cancelled_by: string | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
}

export interface TipAllocation {
  employee_id: string;
  employee_code: string;
  employee_full_name: string;
  position_id: string | null;
  employee_status: string;
  minutes: number;
  amount: string;
}

export interface TipPoolDetail extends TipPool {
  allocations: (TipAllocation & {
    id?: string;
    payroll_run_id?: string | null;
    applied_at?: Date | null;
  })[];
  warnings: string[];
}

export interface ApprovedTipShare {
  id: string;
  employee_id: string;
  amount: string;
}

interface StaffRow {
  employee_id: string;
  employee_code: string;
  employee_full_name: string;
  position_id: string | null;
  employee_status: string;
  minutes: number;
}

const DEFAULT_METHOD: Method = 'by_hours_worked';
const UNIT = 10000; /* amounts are kept to 4 decimals */

function money(value: Decimal): string {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

/*
 * Splits "units" (integer ten-thousandths) over the weights, exactly: floor
 * every share, then hand the leftover units one by one to the largest
 * shares first (FR-HRM-018: the rounding goes to the top earners).
 */
export function splitUnits(units: Decimal, weights: Decimal[]): Decimal[] {
  const total = weights.reduce((sum, w) => sum.plus(w), new Decimal(0));

  if (total.isZero()) return weights.map(() => new Decimal(0));

  const shares = weights.map((w) => units.times(w).dividedBy(total).floor());
  let left = units
    .minus(shares.reduce((sum, s) => sum.plus(s), new Decimal(0)))
    .toNumber();
  const order = shares
    .map((share, index) => ({ share, index }))
    .sort((a, b) => b.share.comparedTo(a.share) || a.index - b.index);

  for (let i = 0; left > 0 && order.length > 0; i = (i + 1) % order.length) {
    shares[order[i].index] = shares[order[i].index].plus(1);
    left -= 1;
  }

  return shares;
}

/*
 * FR-HRM-018 / BR-HRM-23 — tips and service charge distribution.
 *
 * Source: POS. Tips = completed pos_payments.tip_amount; service charge =
 * issued pos_invoices.service_charge (when the branch setting includes it),
 * both by business date. Hours = att_daily_summaries.net_minutes of the
 * branch in the period (leavers are included).
 *
 * Methods: equal (every employee with attendance), by_hours_worked,
 * by_role_weight (weights per position add up to exactly 100; inside a
 * role the share follows hours; a role nobody worked in gives its share to
 * the other roles pro rata).
 *
 * Draft → approved (feeds the payroll of period_month as a separate
 * "tips" earning, then the allocations are marked applied when the payroll
 * is approved) | cancelled (only while nothing was applied).
 */
@Injectable()
export class TipDistributionsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ settings ------------------------ */

  getSettings(branchId: string, scope: DataScope): Promise<TipSettings> {
    assertBranchInScope(scope, branchId);

    return this.readSettings(this.db(), branchId);
  }

  async updateSettings(
    dto: UpdateTipSettingsDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TipSettings> {
    assertBranchInScope(scope, dto.branch_id);

    const weights = dto.role_weights ?? [];

    if (dto.method === 'by_role_weight') {
      const total = weights.reduce(
        (sum, w) => sum.plus(w.weight_percent),
        new Decimal(0),
      );

      /* BR-HRM-23 */
      if (weights.length === 0 || !total.eq(100)) {
        throw new UnprocessableEntityException({
          code: 'TIP_WEIGHTS_NOT_100',
          message: 'The role weights must add up to exactly 100%.',
          total: total.toFixed(2),
        });
      }

      if (new Set(weights.map((w) => w.position_id)).size !== weights.length) {
        throw new UnprocessableEntityException({
          code: 'TIP_WEIGHTS_DUPLICATE_ROLE',
          message: 'A position appears twice in the weights.',
        });
      }
    }

    await this.db()('hr_tip_settings')
      .withSchema(APP)
      .insert({
        branch_id: dto.branch_id,
        method: dto.method,
        include_service_charge: dto.include_service_charge ?? true,
        role_weights: JSON.stringify(weights),
        updated_by: actorUserId,
      })
      .onConflict('branch_id')
      .merge({
        method: dto.method,
        include_service_charge: dto.include_service_charge ?? true,
        role_weights: JSON.stringify(weights),
        updated_by: actorUserId,
        updated_at: this.db().fn.now(),
      });

    return this.readSettings(this.db(), dto.branch_id);
  }

  /* ----------------------------- pools ---------------------------- */

  async preview(
    dto: CreateTipDistributionDto,
    scope: DataScope,
  ): Promise<{
    totals: { tips: string; service_charge: string; pool: string };
    method: Method;
    allocations: TipAllocation[];
    warnings: string[];
  }> {
    assertBranchInScope(scope, dto.branch_id);
    this.assertRange(dto);

    const computed = await this.compute(this.db(), dto);

    return {
      totals: {
        tips: money(computed.tips),
        service_charge: money(computed.serviceCharge),
        pool: money(computed.tips.plus(computed.serviceCharge)),
      },
      method: computed.settings.method,
      allocations: computed.allocations,
      warnings: computed.warnings,
    };
  }

  async create(
    dto: CreateTipDistributionDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TipPoolDetail> {
    assertBranchInScope(scope, dto.branch_id);
    this.assertRange(dto);

    const id = await this.db().transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
        `hr_tip_pool:${dto.branch_id}`,
      ]);

      const overlap = await trx('hr_tip_pools')
        .withSchema(APP)
        .where({ branch_id: dto.branch_id })
        .whereNot('status', 'cancelled')
        .where('period_start', '<=', dto.period_end)
        .where('period_end', '>=', dto.period_start)
        .select<{ id: string }[]>('id')
        .first();

      if (overlap) {
        throw new ConflictException({
          code: 'TIP_POOL_OVERLAP',
          message: 'A distribution already covers part of this period.',
          pool_id: overlap.id,
        });
      }

      const computed = await this.compute(trx, dto);
      const pool = computed.tips.plus(computed.serviceCharge);

      if (pool.lessThanOrEqualTo(0)) {
        throw new UnprocessableEntityException({
          code: 'TIP_POOL_EMPTY',
          message: 'There are no tips or service charge in this period.',
        });
      }

      if (computed.allocations.length === 0) {
        throw new UnprocessableEntityException({
          code: 'TIP_NO_ELIGIBLE_EMPLOYEES',
          message:
            'No employee has attendance (or a role weight) in this period.',
          warnings: computed.warnings,
        });
      }

      const [row] = await trx('hr_tip_pools')
        .withSchema(APP)
        .insert({
          branch_id: dto.branch_id,
          period_start: dto.period_start,
          period_end: dto.period_end,
          period_month: `${dto.payroll_month ?? dto.period_end.slice(0, 7)}-01`,
          method: computed.settings.method,
          include_service_charge: computed.settings.include_service_charge,
          tips_total: money(computed.tips),
          service_charge_total: money(computed.serviceCharge),
          pool_total: money(pool),
          employees_count: computed.allocations.length,
          notes: dto.notes?.trim() || null,
          created_by: actorUserId,
        })
        .returning<TipPool[]>('*');

      await trx('hr_tip_pool_allocations')
        .withSchema(APP)
        .insert(
          computed.allocations.map((a) => ({
            pool_id: row.id,
            employee_id: a.employee_id,
            position_id: a.position_id,
            minutes: a.minutes,
            amount: a.amount,
          })),
        );

      return row.id;
    });

    return this.detail(id, scope);
  }

  async recalculate(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TipPoolDetail> {
    await this.db().transaction(async (trx) => {
      const pool = await this.lockPool(trx, id, scope);

      this.assertStatus(pool, ['draft']);

      const computed = await this.compute(trx, {
        branch_id: pool.branch_id,
        period_start: pool.period_start,
        period_end: pool.period_end,
      });
      const total = computed.tips.plus(computed.serviceCharge);

      if (total.lessThanOrEqualTo(0) || computed.allocations.length === 0) {
        throw new UnprocessableEntityException({
          code: 'TIP_POOL_EMPTY',
          message: 'Nothing left to distribute for this period.',
        });
      }

      await trx('hr_tip_pool_allocations')
        .withSchema(APP)
        .where({ pool_id: id })
        .delete();
      await trx('hr_tip_pool_allocations')
        .withSchema(APP)
        .insert(
          computed.allocations.map((a) => ({
            pool_id: id,
            employee_id: a.employee_id,
            position_id: a.position_id,
            minutes: a.minutes,
            amount: a.amount,
          })),
        );
      await trx('hr_tip_pools')
        .withSchema(APP)
        .where({ id })
        .update({
          method: computed.settings.method,
          include_service_charge: computed.settings.include_service_charge,
          tips_total: money(computed.tips),
          service_charge_total: money(computed.serviceCharge),
          pool_total: money(total),
          employees_count: computed.allocations.length,
          updated_by: actorUserId,
          updated_at: trx.fn.now(),
        });
    });

    return this.detail(id, scope);
  }

  async approve(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TipPoolDetail> {
    await this.db().transaction(async (trx) => {
      const pool = await this.lockPool(trx, id, scope);

      this.assertStatus(pool, ['draft']);

      const posted = await trx('hr_payroll_runs')
        .withSchema(APP)
        .where({ period_month: pool.period_month, status: 'posted' })
        .select<{ id: string }[]>('id')
        .first();

      if (posted) {
        throw new ConflictException({
          code: 'PAYROLL_ALREADY_POSTED',
          message:
            'The payroll of that month is already approved; choose a later payroll month.',
        });
      }

      /* BR-HRM-23 / exactness: the shares add up to the pool */
      const sum = await trx('hr_tip_pool_allocations')
        .withSchema(APP)
        .where({ pool_id: id })
        .sum<{ sum: string | null }[]>('amount as sum');

      if (!new Decimal(sum[0]?.sum ?? 0).eq(pool.pool_total)) {
        throw new UnprocessableEntityException({
          code: 'TIP_ALLOCATION_MISMATCH',
          message: 'The shares do not add up to the pool; recalculate first.',
        });
      }

      await trx('hr_tip_pools').withSchema(APP).where({ id }).update({
        status: 'approved',
        approved_by: actorUserId,
        approved_at: trx.fn.now(),
        updated_at: trx.fn.now(),
      });
    });

    return this.detail(id, scope);
  }

  async cancel(
    id: string,
    dto: CancelTipDistributionDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<TipPoolDetail> {
    await this.db().transaction(async (trx) => {
      const pool = await this.lockPool(trx, id, scope);

      this.assertStatus(pool, ['draft', 'approved']);

      const applied = await trx('hr_tip_pool_allocations')
        .withSchema(APP)
        .where({ pool_id: id })
        .whereNotNull('applied_at')
        .select<{ id: string }[]>('id')
        .first();

      if (applied) {
        throw new ConflictException({
          code: 'TIP_POOL_APPLIED',
          message: 'The payroll already paid this distribution.',
        });
      }

      await trx('hr_tip_pools').withSchema(APP).where({ id }).update({
        status: 'cancelled',
        cancelled_by: actorUserId,
        cancelled_at: trx.fn.now(),
        cancel_reason: dto.reason.trim(),
        updated_at: trx.fn.now(),
      });
    });

    return this.detail(id, scope);
  }

  async list(
    query: ListTipDistributionsQueryDto,
    scope: DataScope,
  ): Promise<{ items: TipPool[]; total: number; page: number; limit: number }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const build = (): Knex.QueryBuilder => {
      const q = this.db()('hr_tip_pools').withSchema(APP);

      if (query.branch_id) void q.where('branch_id', query.branch_id);
      if (query.status) void q.where('status', query.status);

      applyBranchScope(q, 'branch_id', scope);

      return q;
    };

    const items = await build()
      .select<TipPool[]>('*')
      .orderBy('period_start', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);
    const counted = await build().count<{ count: string }[]>('id as count');

    return { items, total: Number(counted[0]?.count ?? 0), page, limit };
  }

  async detail(id: string, scope: DataScope): Promise<TipPoolDetail> {
    const pool = await this.db()('hr_tip_pools')
      .withSchema(APP)
      .where({ id })
      .select<TipPool[]>('*')
      .first();

    if (!pool) throw this.notFound();

    assertBranchInScope(scope, pool.branch_id);

    const allocations = await this.db()
      .from(`${APP}.hr_tip_pool_allocations as a`)
      .join(`${APP}.hr_employees as e`, 'e.id', 'a.employee_id')
      .where('a.pool_id', id)
      .orderBy('a.amount', 'desc')
      .select<TipPoolDetail['allocations']>(
        'a.id',
        'a.employee_id',
        'e.employee_code',
        'e.full_name as employee_full_name',
        'a.position_id',
        'e.employment_status as employee_status',
        'a.minutes',
        'a.amount',
        'a.payroll_run_id',
        'a.applied_at',
      );
    const warnings: string[] = [];

    if (pool.status === 'approved') {
      const leavers = allocations.filter(
        (a) => a.employee_status === 'terminated' && !a.applied_at,
      );

      if (leavers.length > 0) {
        warnings.push(
          'LEAVER_SHARE_NOT_IN_PAYROLL: terminated employees without a payroll line in that month are not paid by the payroll; settle them separately.',
        );
      }
    }

    return { ...pool, allocations, warnings };
  }

  /* --------------------------- payroll side ------------------------ */

  /*
   * The approved, not yet paid shares of a payroll month.
   */
  async listApprovedForMonth(
    db: Db,
    monthStart: string,
  ): Promise<ApprovedTipShare[]> {
    const rows = await db
      .from(`${APP}.hr_tip_pool_allocations as a`)
      .join(`${APP}.hr_tip_pools as p`, 'p.id', 'a.pool_id')
      .where('p.status', 'approved')
      .where('p.period_month', monthStart)
      .whereNull('a.applied_at')
      .where('a.amount', '>', 0)
      .select<ApprovedTipShare[]>(
        'a.id',
        'a.employee_id',
        db.raw('a.amount::text AS amount'),
      );

    return rows;
  }

  async markApplied(
    trx: Knex.Transaction,
    payrollRunId: string,
    allocationIds: string[],
  ): Promise<void> {
    if (allocationIds.length === 0) return;

    await trx('hr_tip_pool_allocations')
      .withSchema(APP)
      .whereIn('id', allocationIds)
      .whereNull('applied_at')
      .update({ payroll_run_id: payrollRunId, applied_at: trx.fn.now() });
  }

  /* ------------------------------ compute -------------------------- */

  private async compute(
    db: Db,
    input: { branch_id: string; period_start: string; period_end: string },
  ): Promise<{
    settings: TipSettings;
    tips: Decimal;
    serviceCharge: Decimal;
    allocations: TipAllocation[];
    warnings: string[];
  }> {
    const settings = await this.readSettings(db, input.branch_id);
    const warnings: string[] = [];

    const tipRow = await db.raw<{ rows: { total: string }[] }>(
      `SELECT COALESCE(SUM(p.tip_amount), 0)::text AS total
         FROM ${APP}.pos_payments p
         JOIN ${APP}.pos_orders o ON o.id = p.order_id
        WHERE p.branch_id = ? AND p.status = 'completed'
          AND o.business_date BETWEEN ?::date AND ?::date`,
      [input.branch_id, input.period_start, input.period_end],
    );
    const tips = new Decimal(tipRow.rows[0]?.total ?? 0);
    let serviceCharge = new Decimal(0);

    if (settings.include_service_charge) {
      const scRow = await db.raw<{ rows: { total: string }[] }>(
        `SELECT COALESCE(SUM(i.service_charge), 0)::text AS total
           FROM ${APP}.pos_invoices i
          WHERE i.branch_id = ? AND i.status = 'issued'
            AND i.business_date BETWEEN ?::date AND ?::date`,
        [input.branch_id, input.period_start, input.period_end],
      );

      serviceCharge = new Decimal(scRow.rows[0]?.total ?? 0);
    }

    const staff = await db.raw<{ rows: StaffRow[] }>(
      `SELECT d.employee_id,
              e.employee_code,
              e.full_name AS employee_full_name,
              e.position_id,
              e.employment_status AS employee_status,
              SUM(d.net_minutes)::int AS minutes
         FROM ${APP}.att_daily_summaries d
         JOIN ${APP}.hr_employees e ON e.id = d.employee_id
        WHERE d.branch_id = ? AND d.work_date BETWEEN ?::date AND ?::date
          AND d.net_minutes > 0
        GROUP BY d.employee_id, e.employee_code, e.full_name, e.position_id,
                 e.employment_status
        ORDER BY e.full_name`,
      [input.branch_id, input.period_start, input.period_end],
    );
    let people = staff.rows;
    const units = tips.plus(serviceCharge).times(UNIT).toDecimalPlaces(0);
    let weights: Decimal[];

    if (settings.method === 'equal') {
      weights = people.map(() => new Decimal(1));
    } else if (settings.method === 'by_hours_worked') {
      weights = people.map((p) => new Decimal(p.minutes));
    } else {
      /* by_role_weight: role share, inside the role by hours */
      const roleWeight = new Map(
        settings.role_weights.map((w) => [w.position_id, w.weight_percent]),
      );
      const unweighted = people.filter(
        (p) => !p.position_id || !roleWeight.has(p.position_id),
      );

      if (unweighted.length > 0) {
        warnings.push(
          `NO_ROLE_WEIGHT: ${unweighted.length} employee(s) have a position without a weight and get nothing.`,
        );
      }

      people = people.filter(
        (p) => p.position_id !== null && roleWeight.has(p.position_id),
      );

      const minutesByRole = new Map<string, number>();

      for (const p of people) {
        const key = p.position_id as string;

        minutesByRole.set(key, (minutesByRole.get(key) ?? 0) + p.minutes);
      }

      /* a role with nobody present gives its share to the others, pro rata */
      weights = people.map((p) => {
        const key = p.position_id as string;
        const rolePercent = new Decimal(roleWeight.get(key) ?? 0);

        return rolePercent
          .times(p.minutes)
          .dividedBy(minutesByRole.get(key) ?? 1);
      });
    }

    const shares = splitUnits(units, weights);

    return {
      settings,
      tips,
      serviceCharge,
      warnings,
      allocations: people
        .map((p, index) => ({
          employee_id: p.employee_id,
          employee_code: p.employee_code,
          employee_full_name: p.employee_full_name,
          position_id: p.position_id,
          employee_status: p.employee_status,
          minutes: p.minutes,
          amount: money(shares[index].dividedBy(UNIT)),
        }))
        .filter((a) => new Decimal(a.amount).greaterThan(0)),
    };
  }

  /* ------------------------------ helpers -------------------------- */

  private async readSettings(db: Db, branchId: string): Promise<TipSettings> {
    const row = await db('hr_tip_settings')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .select<
        {
          method: Method;
          include_service_charge: boolean;
          role_weights: RoleWeight[];
        }[]
      >('method', 'include_service_charge', 'role_weights')
      .first();

    if (!row) {
      return {
        branch_id: branchId,
        method: DEFAULT_METHOD,
        include_service_charge: true,
        role_weights: [],
        is_default: true,
      };
    }

    return {
      branch_id: branchId,
      method: row.method,
      include_service_charge: row.include_service_charge,
      role_weights: row.role_weights,
      is_default: false,
    };
  }

  private assertRange(dto: CreateTipDistributionDto): void {
    if (dto.period_end < dto.period_start) {
      throw new UnprocessableEntityException({
        code: 'TIP_PERIOD_INVALID',
        message: 'period_end cannot be before period_start.',
      });
    }
  }

  private async lockPool(
    trx: Knex.Transaction,
    id: string,
    scope: DataScope,
  ): Promise<TipPool> {
    const pool = await trx('hr_tip_pools')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<TipPool[]>('*')
      .first();

    if (!pool) throw this.notFound();

    assertBranchInScope(scope, pool.branch_id);

    return pool;
  }

  private assertStatus(pool: TipPool, allowed: TipPool['status'][]): void {
    if (!allowed.includes(pool.status)) {
      throw new ConflictException({
        code: 'INVALID_TIP_POOL_STATUS',
        message: `Not allowed while the distribution is ${pool.status}.`,
        status: pool.status,
        allowed_statuses: allowed,
      });
    }
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'TIP_POOL_NOT_FOUND',
      message: 'Tip distribution was not found.',
    });
  }
}
