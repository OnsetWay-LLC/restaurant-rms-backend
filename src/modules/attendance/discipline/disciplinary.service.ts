import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { NotificationsService } from '../../notifications/notifications.service';
import { assertCreatorNotApprover } from '../approval-sod';
import { AttendanceRepository } from '../attendance.repository';

import { CreateDisciplinaryDto } from './dto/create-disciplinary.dto';
import { LatenessPolicyDto } from './dto/lateness-policy.dto';
import { ListDisciplinaryQueryDto } from './dto/list-disciplinary-query.dto';
import { BranchPeriodDto } from './dto/period.dto';

import { DisciplineRepository } from './discipline.repository';
import type { DisciplinaryActionView, LatenessTier } from './discipline.types';

const TIER_CATEGORY = {
  warning: 'warning',
  written_warning: 'written_warning',
  salary_deduction: 'deduction',
} as const;

/*
 * FR-HRM-009 — penalties and incentives (branch manager records, HR
 * approves; only approved ones reach the payroll).
 * FR-ATT-024 — lateness tiers per month.
 */
@Injectable()
export class DisciplinaryService {
  constructor(
    private readonly disciplineRepository: DisciplineRepository,
    private readonly attendanceRepository: AttendanceRepository,
    private readonly notifications: NotificationsService,
  ) {}

  /* ------------------------------ manual -------------------------- */

  async create(
    dto: CreateDisciplinaryDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<DisciplinaryActionView> {
    const employee = await this.attendanceRepository.findEmployee(
      dto.employee_id,
    );

    if (!employee) {
      throw new NotFoundException({
        code: 'EMPLOYEE_NOT_FOUND',
        message: 'Employee was not found.',
      });
    }

    assertBranchInScope(scope, employee.branch_id);

    const actorEmployeeId =
      await this.attendanceRepository.findEmployeeIdByUser(actorUserId);

    if (actorEmployeeId === employee.id) {
      throw new ForbiddenException({
        code: 'CANNOT_ACT_ON_SELF',
        message: 'You cannot record a penalty or incentive for yourself.',
      });
    }

    const money = dto.category === 'deduction' || dto.category === 'bonus';

    if (money && (dto.amount === undefined) === (dto.days === undefined)) {
      throw new UnprocessableEntityException({
        code: 'AMOUNT_OR_DAYS_REQUIRED',
        message:
          'A deduction / bonus needs either amount or days (one of them).',
      });
    }

    if (!money && (dto.amount !== undefined || dto.days !== undefined)) {
      throw new UnprocessableEntityException({
        code: 'AMOUNT_NOT_ALLOWED',
        message: 'A warning has no amount or days.',
      });
    }

    if (!dto.reason.trim()) {
      throw new UnprocessableEntityException({
        code: 'REASON_REQUIRED',
        message: 'A reason is required.',
      });
    }

    if (dto.is_recurring && dto.category !== 'bonus') {
      throw new UnprocessableEntityException({
        code: 'RECURRING_ONLY_FOR_BONUS',
        message: 'Only an incentive (bonus) can be recurring.',
      });
    }

    const period = dto.period ?? new Date().toISOString().slice(0, 7);
    const requested = `${period}-01`;
    const payMonth = await this.disciplineRepository.openPayrollMonth(
      this.disciplineRepository.knex,
      requested,
    );

    const id = await this.disciplineRepository.insertAction(
      this.disciplineRepository.knex,
      {
        employee_id: employee.id,
        branch_id: employee.branch_id,
        action_type: dto.category === 'bonus' ? 'incentive' : 'penalty',
        category: dto.category,
        reason: dto.reason.trim(),
        amount:
          dto.amount !== undefined ? new Decimal(dto.amount).toFixed(4) : null,
        days: dto.days !== undefined ? new Decimal(dto.days).toFixed(2) : null,
        period_month: payMonth,
        original_period_month: payMonth !== requested ? requested : null,
        is_recurring: dto.category === 'bonus' && dto.is_recurring === true,
        source: 'manual',
        created_by: actorUserId,
      },
    );

    await this.notifications.notifySafe({
      type: 'discipline.pending',
      params: {
        employee_name: employee.full_name,
        category: dto.category,
        period: payMonth.slice(0, 7),
      },
      entity: { kind: 'disciplinary_action', id, label: dto.category },
      branchId: employee.branch_id,
      actorUserId,
      recipients: {
        permissions: [
          {
            code: 'hr.disciplinary_action.approve',
            branchId: employee.branch_id,
          },
        ],
      },
      groupKey: `discipline.pending:${employee.branch_id}`,
      dedupeKey: `discipline.pending:${id}`,
    });

    return this.getView(id);
  }

  async list(
    query: ListDisciplinaryQueryDto,
    scope: DataScope | null,
    employeeId?: string,
  ): Promise<{
    items: DisciplinaryActionView[];
    total: number;
    page: number;
    limit: number;
  }> {
    if (query.branch_id && scope) assertBranchInScope(scope, query.branch_id);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { items, total } = await this.disciplineRepository.listActions(
      {
        branch_id: query.branch_id,
        employee_id: employeeId ?? query.employee_id,
        status: query.status,
        action_type: query.action_type,
        period_month: query.period ? `${query.period}-01` : undefined,
        limit,
        offset: (page - 1) * limit,
      },
      scope,
    );

    return { items, total, page, limit };
  }

  async getOne(id: string, scope: DataScope): Promise<DisciplinaryActionView> {
    const view = await this.getView(id);

    assertBranchInScope(scope, view.branch_id);

    return view;
  }

  async decide(
    id: string,
    decision: 'approve' | 'reject',
    reason: string | undefined,
    actorUserId: string,
    scope: DataScope,
  ): Promise<DisciplinaryActionView> {
    const actorEmployeeId =
      await this.attendanceRepository.findEmployeeIdByUser(actorUserId);

    await this.disciplineRepository.knex.transaction(async (trx) => {
      const action = await this.disciplineRepository.findAction(trx, id);

      if (!action) throw this.notFound();

      assertBranchInScope(scope, action.branch_id);

      if (actorEmployeeId === action.employee_id) {
        throw new ForbiddenException({
          code: 'CANNOT_APPROVE_OWN_REQUEST',
          message: 'You cannot decide on your own penalty or incentive.',
        });
      }

      /* G1: the person who recorded it cannot approve it (unless allow_self_approval) */
      if (decision === 'approve') {
        await assertCreatorNotApprover(trx, action.created_by, actorUserId);
      }

      if (action.status !== 'pending_approval') {
        throw new ConflictException({
          code: 'ALREADY_DECIDED',
          message: `This action is already ${action.status}.`,
          status: action.status,
        });
      }

      /*
       * The payroll of its month was approved meanwhile: it moves to
       * the next open month.
       */
      const payMonth =
        decision === 'approve'
          ? await this.disciplineRepository.openPayrollMonth(
              trx,
              action.period_month,
            )
          : action.period_month;

      await this.disciplineRepository.updateAction(trx, id, {
        ...(payMonth !== action.period_month
          ? {
              period_month: payMonth,
              original_period_month:
                action.original_period_month ?? action.period_month,
            }
          : {}),
        status: decision === 'approve' ? 'approved' : 'rejected',
        decided_by: actorUserId,
        decided_at: new Date(),
        rejection_reason: decision === 'reject' ? (reason ?? '').trim() : null,
      });

      await this.notifications.resolve(trx, {
        kind: 'disciplinary_action',
        id,
      });

      if (decision === 'approve') {
        const employee = await this.notifications.employeeInfo(
          trx,
          action.employee_id,
        );

        await this.notifications.notify(trx, {
          type:
            action.action_type === 'incentive'
              ? 'discipline.incentive_added'
              : 'discipline.penalty_applied',
          params: {
            category: action.category,
            amount: action.amount
              ? new Decimal(action.amount).toFixed(2)
              : null,
            days: action.days ? new Decimal(action.days).toFixed(2) : null,
            currency_code: await this.notifications.branchCurrency(
              trx,
              action.branch_id,
            ),
            period: payMonth.slice(0, 7),
          },
          entity: {
            kind: 'disciplinary_action',
            id,
            label: action.category,
          },
          branchId: action.branch_id,
          actorUserId,
          recipients: { userIds: [employee?.user_id] },
          dedupeKey: `discipline.approved:${id}`,
        });
      }
    });

    return this.getView(id);
  }

  /*
   * Pending only; by the one who recorded it or an approver.
   */
  async cancel(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<DisciplinaryActionView> {
    await this.disciplineRepository.knex.transaction(async (trx) => {
      const action = await this.disciplineRepository.findAction(trx, id);

      if (!action) throw this.notFound();

      assertBranchInScope(scope, action.branch_id);

      if (action.status !== 'pending_approval') {
        throw new ConflictException({
          code: 'ALREADY_DECIDED',
          message: `This action is already ${action.status}.`,
          status: action.status,
        });
      }

      await this.disciplineRepository.updateAction(trx, id, {
        status: 'cancelled',
        decided_by: actorUserId,
        decided_at: new Date(),
      });
      await this.notifications.resolve(trx, {
        kind: 'disciplinary_action',
        id,
      });
    });

    return this.getView(id);
  }

  /* ------------------------------ lateness ------------------------ */

  getPolicy(): Promise<LatenessTier[]> {
    return this.disciplineRepository.listTiers();
  }

  async setPolicy(
    dto: LatenessPolicyDto,
    actorUserId: string,
  ): Promise<LatenessTier[]> {
    const tiers = [...dto.tiers].sort(
      (a, b) => a.min_occurrences - b.min_occurrences,
    );

    for (let i = 1; i < tiers.length; i += 1) {
      if (tiers[i]?.min_occurrences === tiers[i - 1]?.min_occurrences) {
        throw new UnprocessableEntityException({
          code: 'DUPLICATE_TIER',
          message: 'Two tiers cannot have the same min_occurrences.',
        });
      }
    }

    for (const tier of tiers) {
      if (
        tier.penalty_type === 'salary_deduction' &&
        !(tier.penalty_days && tier.penalty_days > 0)
      ) {
        throw new UnprocessableEntityException({
          code: 'PENALTY_DAYS_REQUIRED',
          message: 'A salary_deduction tier needs penalty_days > 0.',
        });
      }
    }

    await this.disciplineRepository.replaceTiers(
      tiers.map((tier, index) => ({
        tier_level: index + 1,
        min_occurrences: tier.min_occurrences,
        penalty_type: tier.penalty_type,
        penalty_days:
          tier.penalty_type === 'salary_deduction' ? tier.penalty_days : 0,
        updated_by: actorUserId,
        updated_at: new Date(),
      })),
    );

    return this.disciplineRepository.listTiers();
  }

  /*
   * Counts the late days of the month (daily summaries) and creates a
   * pending penalty for every tier reached; pending penalties of tiers
   * no longer reached (after corrections) are cancelled.
   */
  async evaluateLateness(
    dto: BranchPeriodDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<{
    created: number;
    cancelled: number;
    employees: { employee_id: string; late_days: number }[];
  }> {
    assertBranchInScope(scope, dto.branch_id);

    const monthStart = `${dto.period}-01`;
    const tiers = await this.disciplineRepository.listTiers(true);
    const counts = await this.disciplineRepository.countLateDays(
      dto.branch_id,
      monthStart,
    );
    const existing = await this.disciplineRepository.listLatenessActions(
      dto.branch_id,
      monthStart,
    );
    const lateByEmployee = new Map(
      counts.map((row) => [row.employee_id, Number(row.late_days)]),
    );

    let created = 0;
    let cancelled = 0;

    await this.disciplineRepository.knex.transaction(async (trx) => {
      const payMonth = await this.disciplineRepository.openPayrollMonth(
        trx,
        monthStart,
      );

      for (const action of existing) {
        const tier = tiers.find(
          (t) => t.tier_level === action.lateness_tier_level,
        );
        const late = lateByEmployee.get(action.employee_id) ?? 0;

        if (
          action.status === 'pending_approval' &&
          (!tier || late < tier.min_occurrences)
        ) {
          await this.disciplineRepository.updateAction(trx, action.id, {
            status: 'cancelled',
            decided_by: actorUserId,
            decided_at: new Date(),
            rejection_reason: 'Lateness count changed',
          });
          await this.notifications.resolve(trx, {
            kind: 'disciplinary_action',
            id: action.id,
          });
          cancelled += 1;
        }
      }

      for (const [employeeId, late] of lateByEmployee) {
        for (const tier of tiers) {
          if (late < tier.min_occurrences) continue;

          const has = existing.some(
            (action) =>
              action.employee_id === employeeId &&
              action.lateness_tier_level === tier.tier_level &&
              action.status !== 'cancelled',
          );

          if (has) continue;

          const actionId = await this.disciplineRepository.insertAction(trx, {
            employee_id: employeeId,
            branch_id: dto.branch_id,
            action_type: 'penalty',
            category: TIER_CATEGORY[tier.penalty_type],
            reason: `Repeated lateness: ${late} late days in ${dto.period} (tier ${tier.tier_level}).`,
            days:
              tier.penalty_type === 'salary_deduction'
                ? tier.penalty_days
                : null,
            period_month: payMonth,
            original_period_month: payMonth !== monthStart ? monthStart : null,
            source: 'lateness_policy',
            lateness_tier_level: tier.tier_level,
            lateness_count: late,
            created_by: actorUserId,
          });
          const employee = await this.notifications.employeeInfo(
            trx,
            employeeId,
          );

          await this.notifications.notify(trx, {
            type: 'discipline.pending',
            params: {
              employee_name: employee?.name ?? null,
              category: TIER_CATEGORY[tier.penalty_type],
              period: dto.period,
            },
            entity: {
              kind: 'disciplinary_action',
              id: actionId,
              label: TIER_CATEGORY[tier.penalty_type],
            },
            branchId: dto.branch_id,
            actorUserId,
            recipients: {
              permissions: [
                {
                  code: 'hr.disciplinary_action.approve',
                  branchId: dto.branch_id,
                },
              ],
            },
            groupKey: `discipline.pending:${dto.branch_id}`,
            dedupeKey: `discipline.pending:${actionId}`,
          });
          created += 1;
        }
      }
    });

    return {
      created,
      cancelled,
      employees: [...lateByEmployee].map(([employee_id, late_days]) => ({
        employee_id,
        late_days,
      })),
    };
  }

  private async getView(id: string): Promise<DisciplinaryActionView> {
    const view = await this.disciplineRepository.findActionView(id);

    if (!view) throw this.notFound();

    return view;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'DISCIPLINARY_ACTION_NOT_FOUND',
      message: 'Penalty / incentive was not found.',
    });
  }
}
