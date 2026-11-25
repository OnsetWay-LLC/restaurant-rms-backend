import {
  ConflictException,
  ForbiddenException,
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

import { AdvancePolicyService } from './advance-policy.service';
import type { EligibilityResult } from './advance-policy.service';
import {
  addMonthsTo,
  buildEqualSchedule,
  buildPercentSchedule,
} from './advance-schedule';
import type { ScheduleItem } from './advance-schedule';
import type {
  DashboardQueryDto,
  DeferInstallmentDto,
  OverdueQueryDto,
  RescheduleAdvanceDto,
} from './dto/advance-policy.dto';

import { AdvancesRepository } from './advances.repository';
import type { AdvanceRequest, RepaymentLine } from './advances.types';

const APP = 'app';

export interface PlanChange {
  id: string;
  advance_id: string;
  line_id: string | null;
  change_type: 'reschedule' | 'defer';
  old_value: unknown;
  new_value: unknown;
  reason: string;
  changed_by: string;
  changed_at: Date;
}

export interface AdvanceDashboard {
  filters: {
    branch_id: string | null;
    date_from: string | null;
    date_to: string | null;
  };
  outstanding: {
    advances: number;
    debtor_employees: number;
    total_balance: string;
  };
  by_status: {
    status: string;
    count: number;
    amount: string;
    balance: string;
  }[];
  overdue: { installments: number; employees: number; amount: string };
  due_this_month: { installments: number; amount: string };
}

export interface OverdueInstallment {
  line_id: string;
  advance_id: string;
  request_number: string;
  employee_id: string;
  employee_code: string;
  employee_full_name: string;
  branch_id: string;
  installment_number: number;
  due_month: string;
  expected_amount: string;
  paid_amount: string;
  outstanding: string;
  months_overdue: number;
}

export interface MyAdvanceSummary {
  employee_id: string;
  open_advances: number;
  remaining_balance: string;
  next_installment: {
    advance_id: string;
    request_number: string;
    due_month: string;
    expected_amount: string;
    outstanding: string;
  } | null;
}

/* BR-ADV-15: an installment past its month with nothing (or only part) taken */
const OVERDUE_SQL = `l.status = 'upcoming' AND a.status = 'disbursed'
  AND (l.due_month < date_trunc('month', current_date)::date
       OR (l.paid_amount > 0 AND l.payroll_run_id IS NOT NULL
           AND l.due_month <= date_trunc('month', current_date)::date))`;

function money(value: Decimal): string {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

/*
 * FR-ADV-014 follow-up dashboard + overdue list, FR-ADV-010 reschedule the
 * remaining balance, FR-ADV-011 defer an installment (BR-ADV-11/13).
 * Lines that already took money (paid_amount > 0) are never changed or
 * cancelled; only future, untouched installments move.
 */
@Injectable()
export class AdvanceFollowupService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly advancesRepository: AdvancesRepository,
    private readonly policyService: AdvancePolicyService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ----------------------------- dashboard ------------------------- */

  async dashboard(
    query: DashboardQueryDto,
    scope: DataScope,
  ): Promise<AdvanceDashboard> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    const base = (): Knex.QueryBuilder => {
      const q = this.db().from(`${APP}.adv_advance_requests as a`);

      if (query.branch_id) void q.where('a.branch_id', query.branch_id);
      if (query.date_from) void q.where('a.created_at', '>=', query.date_from);
      if (query.date_to)
        void q.whereRaw(`a.created_at < (?::date + 1)`, [query.date_to]);

      applyBranchScope(q, 'a.branch_id', scope);

      return q;
    };

    const outstanding = await base()
      .where('a.status', 'disbursed')
      .where('a.remaining_balance', '>', 0)
      .select<{ n: string; employees: string; balance: string }[]>(
        this.db().raw('count(*)::text AS n'),
        this.db().raw('count(DISTINCT a.employee_id)::text AS employees'),
        this.db().raw('COALESCE(sum(a.remaining_balance), 0)::text AS balance'),
      );

    const byStatus = await base()
      .groupBy('a.status')
      .select<{ status: string; n: string; amount: string; balance: string }[]>(
        'a.status',
        this.db().raw('count(*)::text AS n'),
        this.db().raw('COALESCE(sum(a.amount), 0)::text AS amount'),
        this.db().raw('COALESCE(sum(a.remaining_balance), 0)::text AS balance'),
      );

    const lines = (): Knex.QueryBuilder => {
      const q = this.db()
        .from(`${APP}.adv_repayment_lines as l`)
        .join(`${APP}.adv_advance_requests as a`, 'a.id', 'l.advance_id');

      if (query.branch_id) void q.where('a.branch_id', query.branch_id);

      applyBranchScope(q, 'a.branch_id', scope);

      return q;
    };

    const overdue = await lines()
      .whereRaw(OVERDUE_SQL)
      .select<{ n: string; employees: string; amount: string }[]>(
        this.db().raw('count(*)::text AS n'),
        this.db().raw('count(DISTINCT l.employee_id)::text AS employees'),
        this.db().raw(
          'COALESCE(sum(l.expected_amount - l.paid_amount), 0)::text AS amount',
        ),
      );

    const dueNow = await lines()
      .whereRaw(
        `l.status = 'upcoming' AND a.status = 'disbursed'
         AND l.due_month = date_trunc('month', current_date)::date`,
      )
      .select<{ n: string; amount: string }[]>(
        this.db().raw('count(*)::text AS n'),
        this.db().raw(
          'COALESCE(sum(l.expected_amount - l.paid_amount), 0)::text AS amount',
        ),
      );

    return {
      filters: {
        branch_id: query.branch_id ?? null,
        date_from: query.date_from ?? null,
        date_to: query.date_to ?? null,
      },
      outstanding: {
        advances: Number(outstanding[0]?.n ?? 0),
        debtor_employees: Number(outstanding[0]?.employees ?? 0),
        total_balance: outstanding[0]?.balance ?? '0',
      },
      by_status: byStatus.map((row) => ({
        status: row.status,
        count: Number(row.n),
        amount: row.amount,
        balance: row.balance,
      })),
      overdue: {
        installments: Number(overdue[0]?.n ?? 0),
        employees: Number(overdue[0]?.employees ?? 0),
        amount: overdue[0]?.amount ?? '0',
      },
      due_this_month: {
        installments: Number(dueNow[0]?.n ?? 0),
        amount: dueNow[0]?.amount ?? '0',
      },
    };
  }

  async overdue(
    query: OverdueQueryDto,
    scope: DataScope,
  ): Promise<{
    items: OverdueInstallment[];
    total: number;
    page: number;
    limit: number;
  }> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const build = (): Knex.QueryBuilder => {
      const q = this.db()
        .from(`${APP}.adv_repayment_lines as l`)
        .join(`${APP}.adv_advance_requests as a`, 'a.id', 'l.advance_id')
        .join(`${APP}.hr_employees as e`, 'e.id', 'l.employee_id')
        .whereRaw(OVERDUE_SQL);

      if (query.branch_id) void q.where('a.branch_id', query.branch_id);

      applyBranchScope(q, 'a.branch_id', scope);

      return q;
    };

    const items = await build()
      .select<OverdueInstallment[]>(
        'l.id as line_id',
        'l.advance_id',
        'a.request_number',
        'l.employee_id',
        'e.employee_code',
        'e.full_name as employee_full_name',
        'a.branch_id',
        'l.installment_number',
        'l.due_month',
        'l.expected_amount',
        'l.paid_amount',
        this.db().raw(
          '(l.expected_amount - l.paid_amount)::text AS outstanding',
        ),
        this.db().raw(
          `(extract(year from age(date_trunc('month', current_date), l.due_month)) * 12
            + extract(month from age(date_trunc('month', current_date), l.due_month)))::int AS months_overdue`,
        ),
      )
      .orderBy('l.due_month', 'asc')
      .orderBy('a.request_number', 'asc')
      .limit(limit)
      .offset((page - 1) * limit);
    const counted = await build().count<{ count: string }[]>('l.id as count');

    return { items, total: Number(counted[0]?.count ?? 0), page, limit };
  }

  /* FR-ADV-014: "my advance" — balance and the next installment. */
  async mySummary(userId: string): Promise<MyAdvanceSummary> {
    const employeeId =
      await this.advancesRepository.findEmployeeIdByUser(userId);

    if (!employeeId) {
      throw new ForbiddenException({
        code: 'NOT_LINKED_TO_EMPLOYEE',
        message: 'Your user is not linked to an employee file.',
      });
    }

    const totals = await this.db()
      .from(`${APP}.adv_advance_requests`)
      .where({ employee_id: employeeId, status: 'disbursed' })
      .where('remaining_balance', '>', 0)
      .select<{ n: string; balance: string }[]>(
        this.db().raw('count(*)::text AS n'),
        this.db().raw('COALESCE(sum(remaining_balance), 0)::text AS balance'),
      );

    const next = await this.db()
      .from(`${APP}.adv_repayment_lines as l`)
      .join(`${APP}.adv_advance_requests as a`, 'a.id', 'l.advance_id')
      .where('l.employee_id', employeeId)
      .where('l.status', 'upcoming')
      .where('a.status', 'disbursed')
      .orderBy('l.due_month', 'asc')
      .select<
        {
          advance_id: string;
          request_number: string;
          due_month: string;
          expected_amount: string;
          outstanding: string;
        }[]
      >(
        'l.advance_id',
        'a.request_number',
        'l.due_month',
        'l.expected_amount',
        this.db().raw(
          '(l.expected_amount - l.paid_amount)::text AS outstanding',
        ),
      )
      .first();

    return {
      employee_id: employeeId,
      open_advances: Number(totals[0]?.n ?? 0),
      remaining_balance: totals[0]?.balance ?? '0',
      next_installment: next ?? null,
    };
  }

  /* ---------------------------- eligibility ------------------------ */

  /*
   * FR-ADV-003 — the same check a request goes through, without creating
   * anything (employee_id omitted = myself).
   */
  async checkEligibility(
    userId: string,
    employeeId: string | undefined,
    amount: number,
    scope: DataScope,
  ): Promise<EligibilityResult> {
    const ownId = await this.advancesRepository.findEmployeeIdByUser(userId);
    const targetId = employeeId ?? ownId;

    if (!targetId) {
      throw new ForbiddenException({
        code: 'NOT_LINKED_TO_EMPLOYEE',
        message: 'Your user is not linked to an employee file.',
      });
    }

    const employee = await this.advancesRepository.findEmployee(targetId);

    if (!employee) {
      throw new NotFoundException({
        code: 'EMPLOYEE_NOT_FOUND',
        message: 'Employee was not found.',
      });
    }

    if (targetId !== ownId) assertBranchInScope(scope, employee.branch_id);

    return this.policyService.evaluate(this.db(), targetId, amount);
  }

  /* ---------------------------- plan changes ----------------------- */

  async listChanges(
    advanceId: string,
    scope: DataScope,
  ): Promise<PlanChange[]> {
    const request = await this.advancesRepository.findRequest(
      this.db(),
      advanceId,
    );

    if (!request) throw this.notFound();

    assertBranchInScope(scope, request.branch_id);

    return this.db()('adv_plan_changes')
      .withSchema(APP)
      .where({ advance_id: advanceId })
      .select<PlanChange[]>('*')
      .orderBy('changed_at', 'asc');
  }

  /*
   * FR-ADV-010 — replaces the untouched future installments by a new plan
   * built on the remaining balance (BR-ADV-06: the sum is exact).
   */
  async reschedule(
    id: string,
    dto: RescheduleAdvanceDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<void> {
    const thisMonth = `${new Date().toISOString().slice(0, 7)}-01`;
    const firstDue = `${dto.first_due_month}-01`;

    if (firstDue < thisMonth) {
      throw new UnprocessableEntityException({
        code: 'INVALID_FIRST_DUE_MONTH',
        message: 'The first installment month cannot be in the past.',
      });
    }

    await this.db().transaction(async (trx) => {
      const request = await this.lockDisbursed(trx, id, actorUserId, scope);
      const policy = await this.policyService.findEffective(
        trx,
        request.branch_id,
      );

      if (
        policy &&
        dto.plan_type === 'installments' &&
        (dto.installments_count ?? 1) > policy.max_installments
      ) {
        throw new UnprocessableEntityException({
          code: 'INSTALLMENTS_EXCEED_POLICY',
          message: `The policy allows at most ${policy.max_installments} installments.`,
        });
      }

      if (
        policy &&
        dto.plan_type === 'percent_salary' &&
        new Decimal(dto.percent_of_salary ?? 0).greaterThan(
          policy.max_percent_of_salary,
        )
      ) {
        throw new UnprocessableEntityException({
          code: 'PERCENT_EXCEEDS_POLICY',
          message: `The policy allows at most ${policy.max_percent_of_salary}% of the salary.`,
        });
      }

      const lines = await this.advancesRepository.listLines(trx, id);
      /* partly deducted lines stay as they are; only the rest is rescheduled */
      const kept = lines.filter(
        (line) =>
          line.status === 'upcoming' && new Decimal(line.paid_amount).gt(0),
      );
      const keptOutstanding = kept.reduce(
        (sum, line) =>
          sum.plus(new Decimal(line.expected_amount).minus(line.paid_amount)),
        new Decimal(0),
      );
      const schedulable = new Decimal(request.remaining_balance).minus(
        keptOutstanding,
      );

      if (schedulable.lessThanOrEqualTo(0)) {
        throw new UnprocessableEntityException({
          code: 'NOTHING_TO_SCHEDULE',
          message: 'The open installments already cover the remaining balance.',
        });
      }

      const startNumber =
        lines.reduce((max, line) => Math.max(max, line.installment_number), 0) +
        1;
      let schedule: ScheduleItem[] | null;

      if (dto.plan_type === 'installments') {
        schedule = buildEqualSchedule(
          schedulable,
          dto.installments_count ?? 1,
          firstDue,
          startNumber,
        );
      } else if (dto.plan_type === 'single_payment') {
        schedule = buildEqualSchedule(schedulable, 1, firstDue, startNumber);
      } else {
        schedule = buildPercentSchedule(
          schedulable,
          new Decimal(dto.percent_of_salary ?? 0),
          new Decimal(
            await this.policyService.baseSalary(trx, request.employee_id),
          ),
          firstDue,
          startNumber,
        );
      }

      if (!schedule) {
        throw new UnprocessableEntityException({
          code: 'PLAN_INVALID',
          message:
            'The percent is too low (more than 60 months) or the salary is zero.',
        });
      }

      const old = {
        plan_type: request.plan_type,
        installments_count: request.installments_count,
        first_due_month: request.first_due_month,
        percent_of_salary: request.percent_of_salary,
        cancelled_lines: lines
          .filter(
            (line) =>
              line.status === 'upcoming' &&
              new Decimal(line.paid_amount).isZero(),
          )
          .map((line) => ({
            installment_number: line.installment_number,
            due_month: line.due_month,
            expected_amount: line.expected_amount,
          })),
      };

      await trx('adv_repayment_lines')
        .withSchema(APP)
        .where({ advance_id: id, status: 'upcoming', paid_amount: 0 })
        .update({ status: 'cancelled', updated_at: trx.fn.now() });

      await this.advancesRepository.insertLines(
        trx,
        schedule.map((item) => ({
          advance_id: id,
          employee_id: request.employee_id,
          ...item,
        })),
      );

      const isPercent = dto.plan_type === 'percent_salary';

      await this.advancesRepository.updateRequest(trx, id, {
        plan_type: dto.plan_type,
        installments_count: schedule.length,
        first_due_month: firstDue,
        percent_of_salary: isPercent
          ? new Decimal(dto.percent_of_salary ?? 0).toFixed(2)
          : null,
        percentage_base: isPercent
          ? (policy?.percentage_base ?? 'gross')
          : null,
      });

      await trx('adv_plan_changes')
        .withSchema(APP)
        .insert({
          advance_id: id,
          change_type: 'reschedule',
          old_value: JSON.stringify(old),
          new_value: JSON.stringify({
            plan_type: dto.plan_type,
            installments_count: schedule.length,
            first_due_month: firstDue,
            percent_of_salary: dto.percent_of_salary ?? null,
            scheduled_amount: money(schedulable),
          }),
          reason: dto.reason.trim(),
          changed_by: actorUserId,
        });
    });
  }

  /*
   * FR-ADV-011 — moves an untouched installment and every later one by
   * "months" (BR-ADV-13: at most policy.max_deferrals per advance, default
   * 2, then the full reschedule is the way).
   */
  async deferLine(
    id: string,
    lineId: string,
    dto: DeferInstallmentDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<void> {
    const months = dto.months ?? 1;

    await this.db().transaction(async (trx) => {
      const request = await this.lockDisbursed(trx, id, actorUserId, scope);
      const line = await this.advancesRepository.findLine(trx, lineId);

      if (!line || line.advance_id !== id) {
        throw new NotFoundException({
          code: 'ADVANCE_LINE_NOT_FOUND',
          message: 'Installment was not found.',
        });
      }

      if (line.status !== 'upcoming' || new Decimal(line.paid_amount).gt(0)) {
        throw new ConflictException({
          code: 'INSTALLMENT_ALREADY_DEDUCTED',
          message:
            'Only an installment that has not been deducted can be deferred.',
          status: line.status,
        });
      }

      const policy = await this.policyService.findEffective(
        trx,
        request.branch_id,
      );
      const maxDeferrals = policy?.max_deferrals ?? 2;
      const done = await trx('adv_plan_changes')
        .withSchema(APP)
        .where({ advance_id: id, change_type: 'defer' })
        .count<{ count: string }[]>('id as count');

      if (Number(done[0]?.count ?? 0) >= maxDeferrals) {
        throw new UnprocessableEntityException({
          code: 'DEFERRAL_LIMIT_REACHED',
          message: `This advance was already deferred ${maxDeferrals} times. Reschedule the plan instead.`,
          suggested_action: 'reschedule',
        });
      }

      const shifted = await trx('adv_repayment_lines')
        .withSchema(APP)
        .where({ advance_id: id, status: 'upcoming', paid_amount: 0 })
        .where('installment_number', '>=', line.installment_number)
        .select<RepaymentLine[]>('*')
        .orderBy('installment_number', 'desc');

      /* latest first so the (advance, number) pairs never collide */
      for (const item of shifted) {
        await this.advancesRepository.updateLine(trx, item.id, {
          due_month: addMonthsTo(item.due_month, months),
        });
      }

      await trx('adv_plan_changes')
        .withSchema(APP)
        .insert({
          advance_id: id,
          line_id: lineId,
          change_type: 'defer',
          old_value: JSON.stringify({ due_month: line.due_month }),
          new_value: JSON.stringify({
            due_month: addMonthsTo(line.due_month, months),
            months,
            lines_shifted: shifted.length,
          }),
          reason: dto.reason.trim(),
          changed_by: actorUserId,
        });
    });
  }

  /*
   * A "percent of salary" advance after a payroll deduction: the open,
   * untouched installments are rebuilt from the balance that is left
   * (called by AdvanceDeductionsService).
   */
  async regenerateProjection(
    trx: Knex.Transaction,
    request: AdvanceRequest,
    afterMonth: string,
  ): Promise<void> {
    const fresh = await this.advancesRepository.findRequest(trx, request.id);

    if (
      !fresh ||
      fresh.status !== 'disbursed' ||
      fresh.plan_type !== 'percent_salary' ||
      !fresh.percent_of_salary
    ) {
      return;
    }

    const lines = await this.advancesRepository.listLines(trx, fresh.id);
    const kept = lines.filter(
      (line) =>
        line.status === 'upcoming' && new Decimal(line.paid_amount).gt(0),
    );
    const keptOutstanding = kept.reduce(
      (sum, line) =>
        sum.plus(new Decimal(line.expected_amount).minus(line.paid_amount)),
      new Decimal(0),
    );
    const left = new Decimal(fresh.remaining_balance).minus(keptOutstanding);

    await trx('adv_repayment_lines')
      .withSchema(APP)
      .where({ advance_id: fresh.id, status: 'upcoming', paid_amount: 0 })
      .update({ status: 'cancelled', updated_at: trx.fn.now() });

    if (left.lessThanOrEqualTo(0)) return;

    const schedule = buildPercentSchedule(
      left,
      new Decimal(fresh.percent_of_salary),
      new Decimal(await this.policyService.baseSalary(trx, fresh.employee_id)),
      addMonthsTo(afterMonth, 1),
      lines.reduce((max, line) => Math.max(max, line.installment_number), 0) +
        1,
    );

    /* no usable projection (salary 0): one line for the whole balance */
    const items =
      schedule ??
      buildEqualSchedule(
        left,
        1,
        addMonthsTo(afterMonth, 1),
        lines.reduce((max, line) => Math.max(max, line.installment_number), 0) +
          1,
      );

    await this.advancesRepository.insertLines(
      trx,
      items.map((item) => ({
        advance_id: fresh.id,
        employee_id: fresh.employee_id,
        ...item,
      })),
    );
  }

  /* ----------------------------- helpers --------------------------- */

  private async lockDisbursed(
    trx: Knex.Transaction,
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<AdvanceRequest> {
    const request = await this.advancesRepository.findRequest(trx, id);

    if (!request) throw this.notFound();

    assertBranchInScope(scope, request.branch_id);

    if (
      request.status !== 'disbursed' ||
      new Decimal(request.remaining_balance).lessThanOrEqualTo(0)
    ) {
      throw new ConflictException({
        code: 'INVALID_ADVANCE_STATUS',
        message: 'Only a paid advance with a remaining balance can be changed.',
        status: request.status,
      });
    }

    const ownId =
      await this.advancesRepository.findEmployeeIdByUser(actorUserId);

    if (ownId && ownId === request.employee_id) {
      throw new ForbiddenException({
        code: 'CANNOT_APPROVE_OWN_REQUEST',
        message: 'You cannot change the plan of your own advance.',
      });
    }

    const employee = await this.advancesRepository.findEmployee(
      request.employee_id,
    );

    if (employee?.employment_status === 'terminated') {
      throw new UnprocessableEntityException({
        code: 'EMPLOYEE_TERMINATED',
        message:
          'The employee is terminated; settle the balance through the end-of-service process.',
      });
    }

    return request;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'ADVANCE_NOT_FOUND',
      message: 'Advance request was not found.',
    });
  }
}
