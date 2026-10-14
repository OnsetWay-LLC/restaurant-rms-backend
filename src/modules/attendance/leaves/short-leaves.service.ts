import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';

import { NotificationsService } from '../../notifications/notifications.service';

import { AttendanceRepository } from '../attendance.repository';
import {
  AttendanceSummaryService,
  DEFAULT_SETTINGS,
} from '../attendance-summary.service';
import { timeToMinutes } from '../attendance.utils';

import { CreateShortLeaveDto } from './dto/create-short-leave.dto';
import { DecisionDto } from './dto/decision.dto';
import { ListLeaveRequestsQueryDto } from './dto/list-leave-requests-query.dto';
import { RunConversionDto } from './dto/run-conversion.dto';

import { LeaveBalancesService } from './leave-balances.service';
import type { Actor } from './leave-requests.service';
import { LeaveRequestsService } from './leave-requests.service';
import {
  assertCanActForOthers,
  assertNotOwn,
  invalidStatus,
  monthOf,
} from './leaves.helpers';
import { LeavesRepository } from './leaves.repository';
import type { ShortLeaveRequest, ShortLeaveRequestView } from './leaves.types';

export interface ConversionResult {
  employee_id: string;
  requested_minutes: number;
  carried_in_minutes: number;
  converted_days: number;
  deducted_from_leave_days: string;
  salary_deduction_days: string;
  carried_out_minutes: number;
}

/*
 * FR-ATT-010..016 — short leaves (hours).
 * No monthly cap (project decision). Approval: HR then the branch
 * manager. Each month, every full working day of approved hours
 * becomes one day of the conversion-target leave (annual); without
 * balance it becomes a salary deduction (FR-ATT-015). The remainder
 * carries forward.
 */
@Injectable()
export class ShortLeavesService {
  constructor(
    private readonly leavesRepository: LeavesRepository,
    private readonly attendanceRepository: AttendanceRepository,
    private readonly balancesService: LeaveBalancesService,
    private readonly leaveRequestsService: LeaveRequestsService,
    private readonly summaryService: AttendanceSummaryService,
    private readonly notifications: NotificationsService,
  ) {}

  async create(
    dto: CreateShortLeaveDto,
    actor: Actor,
  ): Promise<ShortLeaveRequestView> {
    const employee = await this.leaveRequestsService.resolveEmployee(
      dto.employee_id,
      actor,
      'att.short_leave.hr_approve',
    );
    const branch = await this.attendanceRepository.findBranch(
      employee.branch_id,
    );
    const timezone = branch?.timezone_code ?? 'UTC';
    const today = await this.attendanceRepository.localDate(
      new Date(),
      timezone,
    );

    const start = timeToMinutes(dto.start_time);
    const end = timeToMinutes(dto.end_time);

    if (end <= start) {
      throw new UnprocessableEntityException({
        code: 'INVALID_TIME_RANGE',
        message: 'end_time must be after start_time.',
      });
    }

    if (
      dto.request_date < today &&
      !hasPermissionForBranch(
        actor.assignments,
        'att.short_leave.retroactive',
        employee.branch_id,
      )
    ) {
      throw new UnprocessableEntityException({
        code: 'PAST_DATE_NOT_ALLOWED',
        message:
          'A short leave for a past date needs att.short_leave.retroactive.',
      });
    }

    /*
     * BR-ATT-15 — inside the planned shift of the day.
     */
    const assignment = await this.attendanceRepository.findDayAssignment(
      employee.id,
      dto.request_date,
    );

    if (assignment) {
      const window = await this.attendanceRepository.plannedWindow(
        dto.request_date,
        dto.start_time,
        dto.end_time,
        timezone,
      );

      if (
        window.start < new Date(assignment.planned_start_at) ||
        window.end > new Date(assignment.planned_end_at)
      ) {
        throw new UnprocessableEntityException({
          code: 'EXCEEDS_SHIFT_DURATION',
          message: 'The short leave must be inside the shift of that day.',
          planned_start_at: assignment.planned_start_at,
          planned_end_at: assignment.planned_end_at,
        });
      }
    } else {
      const settings = await this.attendanceRepository.findSettings(
        employee.branch_id,
      );
      const dayMinutes =
        settings?.default_standard_minutes ??
        DEFAULT_SETTINGS.default_standard_minutes;

      if (end - start > dayMinutes) {
        throw new UnprocessableEntityException({
          code: 'EXCEEDS_SHIFT_DURATION',
          message:
            'A short leave cannot be longer than a working day; request a leave instead.',
        });
      }
    }

    if (
      await this.leavesRepository.hasShortLeaveOverlap(
        employee.id,
        dto.request_date,
        dto.start_time,
        dto.end_time,
      )
    ) {
      throw new ConflictException({
        code: 'SHORT_LEAVE_OVERLAP',
        message: 'There is already a short leave at this time.',
      });
    }

    await this.assertPeriodOpen(employee.id, dto.request_date);

    const id = await this.leavesRepository.insertShortLeave({
      employee_id: employee.id,
      branch_id: employee.branch_id,
      request_date: dto.request_date,
      start_time: dto.start_time,
      end_time: dto.end_time,
      minutes: end - start,
      reason: dto.reason?.trim() || null,
      created_by: actor.userId,
    });

    await this.notifications.notifySafe({
      type: 'short_leave.pending',
      params: {
        employee_name: employee.full_name,
        date: dto.request_date,
        start: dto.start_time,
        end: dto.end_time,
        step: 'hr',
      },
      entity: { kind: 'short_leave_request', id, label: dto.request_date },
      branchId: employee.branch_id,
      actorUserId: actor.userId,
      recipients: {
        permissions: [
          { code: 'att.short_leave.hr_approve', branchId: employee.branch_id },
        ],
      },
      groupKey: `short_leave.pending:hr:${employee.branch_id}`,
      dedupeKey: `short_leave.pending:hr:${id}`,
    });

    return this.getView(id);
  }

  async list(
    query: ListLeaveRequestsQueryDto,
    scope: DataScope | null,
    employeeId?: string,
  ): Promise<{
    items: ShortLeaveRequestView[];
    total: number;
    page: number;
    limit: number;
  }> {
    if (query.branch_id && scope) assertBranchInScope(scope, query.branch_id);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { items, total } = await this.leavesRepository.listShortLeaves(
      {
        branch_id: query.branch_id,
        employee_id: employeeId ?? query.employee_id,
        status: query.status,
        date_from: query.date_from,
        date_to: query.date_to,
        limit,
        offset: (page - 1) * limit,
      },
      scope,
    );

    return { items, total, page, limit };
  }

  async decide(
    id: string,
    step: 'hr' | 'manager',
    dto: DecisionDto,
    actor: Actor,
    scope: DataScope,
  ): Promise<ShortLeaveRequestView> {
    const actorEmployeeId =
      await this.attendanceRepository.findEmployeeIdByUser(actor.userId);
    const expected = step === 'hr' ? 'pending_hr' : 'pending_manager';

    const approved = await this.attendanceRepository.knex.transaction(
      async (trx) => {
        const request = await this.getLocked(trx, id);

        assertBranchInScope(scope, request.branch_id);
        assertNotOwn(actorEmployeeId, request.employee_id);

        if (request.status !== expected) {
          throw invalidStatus(request.status, [expected]);
        }

        if (step === 'manager') {
          await this.summaryService.assertOpen(trx, request.employee_id, [
            request.request_date,
          ]);
        }

        const by = step === 'hr' ? 'hr_decided_by' : 'manager_decided_by';
        const at = step === 'hr' ? 'hr_decided_at' : 'manager_decided_at';

        if (dto.decision === 'reject') {
          await this.leavesRepository.updateShortLeave(trx, id, {
            status: 'rejected',
            [by]: actor.userId,
            [at]: new Date(),
            rejection_reason: (dto.reason ?? '').trim(),
          });
          await this.notifyShort(
            trx,
            request,
            actor.userId,
            'rejected',
            dto.reason,
          );
          return null;
        }

        await this.leavesRepository.updateShortLeave(trx, id, {
          status: step === 'hr' ? 'pending_manager' : 'approved',
          [by]: actor.userId,
          [at]: new Date(),
        });
        await this.notifyShort(
          trx,
          request,
          actor.userId,
          step === 'hr' ? 'pending_manager' : 'approved',
          null,
        );

        return step === 'manager' ? request : null;
      },
    );

    if (approved) await this.recomputeDay(approved);

    return this.getView(id);
  }

  async cancel(id: string, actor: Actor): Promise<ShortLeaveRequestView> {
    const actorEmployeeId =
      await this.attendanceRepository.findEmployeeIdByUser(actor.userId);

    const cancelled = await this.attendanceRepository.knex.transaction(
      async (trx) => {
        const request = await this.getLocked(trx, id);

        if (actorEmployeeId !== request.employee_id) {
          assertCanActForOthers(
            actor.assignments,
            'att.short_leave.hr_approve',
            request.branch_id,
          );
        }

        if (
          !['pending_hr', 'pending_manager', 'approved'].includes(
            request.status,
          )
        ) {
          throw invalidStatus(request.status, [
            'pending_hr',
            'pending_manager',
            'approved',
          ]);
        }

        await this.summaryService.assertOpen(trx, request.employee_id, [
          request.request_date,
        ]);

        if (request.converted_period) {
          throw new ConflictException({
            code: 'PERIOD_ALREADY_PROCESSED',
            message: 'The hours of this month were already converted.',
          });
        }

        await this.leavesRepository.updateShortLeave(trx, id, {
          status: 'cancelled',
          cancelled_by: actor.userId,
          cancelled_at: new Date(),
        });
        await this.notifications.resolve(trx, {
          kind: 'short_leave_request',
          id,
        });

        return request.status === 'approved' ? request : null;
      },
    );

    if (cancelled) await this.recomputeDay(cancelled);

    return this.getView(id);
  }

  /*
   * FR-ATT-014 / 016 — monthly conversion (manual run, once per
   * employee and month: 409 PERIOD_ALREADY_PROCESSED).
   */
  async runConversion(
    dto: RunConversionDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<{
    period: string;
    processed: ConversionResult[];
    skipped: { employee_id: string; code: string }[];
  }> {
    assertBranchInScope(scope, dto.branch_id);

    const branch = await this.attendanceRepository.findBranch(dto.branch_id);
    const today = await this.attendanceRepository.localDate(
      new Date(),
      branch?.timezone_code ?? 'UTC',
    );
    const monthStart = `${dto.period}-01`;

    if (monthOf(today) <= monthStart) {
      throw new UnprocessableEntityException({
        code: 'PERIOD_NOT_ENDED',
        message: 'The month must be over before converting its hours.',
      });
    }

    const target = await this.leavesRepository.findConversionTarget();

    if (!target) {
      throw new UnprocessableEntityException({
        code: 'NO_CONVERSION_TARGET',
        message: 'Mark one leave type as the conversion target first.',
      });
    }

    const previousMonth = this.previousMonth(monthStart);
    const employees = await this.leavesRepository.listConversionEmployees(
      dto.branch_id,
      monthStart,
      previousMonth,
    );
    const settings = await this.attendanceRepository.findSettings(
      dto.branch_id,
    );
    const dayMinutes =
      settings?.default_standard_minutes ??
      DEFAULT_SETTINGS.default_standard_minutes;
    const year = Number(dto.period.slice(0, 4));

    const processed: ConversionResult[] = [];
    const skipped: { employee_id: string; code: string }[] = [];

    for (const employeeId of employees) {
      /*
       * One transaction per employee: one failure does not stop the
       * others (FR-ATT-016).
       */
      try {
        const result = await this.attendanceRepository.knex.transaction(
          async (
            trx,
          ): Promise<{ skip: string } | { result: ConversionResult }> => {
            await this.attendanceRepository.lockEmployee(trx, employeeId);

            if (
              await this.leavesRepository.findPeriod(
                trx,
                employeeId,
                monthStart,
              )
            ) {
              return { skip: 'PERIOD_ALREADY_PROCESSED' };
            }

            const requests = await this.leavesRepository.listMonthShortLeaves(
              trx,
              employeeId,
              monthStart,
            );

            if (
              requests.some(
                (r) =>
                  r.status === 'pending_hr' || r.status === 'pending_manager',
              )
            ) {
              return { skip: 'PENDING_REQUESTS' };
            }

            const approved = requests.filter(
              (r) => r.status === 'approved' && !r.converted_period,
            );
            const requestedMinutes = approved.reduce(
              (sum, r) => sum + r.minutes,
              0,
            );
            const previous = await this.leavesRepository.findPeriod(
              trx,
              employeeId,
              previousMonth,
            );
            const carriedIn = previous?.carried_out_minutes ?? 0;
            const total = requestedMinutes + carriedIn;
            const days = Math.floor(total / dayMinutes);
            const carriedOut = total - days * dayMinutes;

            const periodId = await this.leavesRepository.insertPeriod(trx, {
              employee_id: employeeId,
              branch_id: dto.branch_id,
              period_month: monthStart,
              requested_minutes: requestedMinutes,
              carried_in_minutes: carriedIn,
              day_minutes: dayMinutes,
              converted_days: days,
              deducted_from_leave_days: 0,
              salary_deduction_days: 0,
              carried_out_minutes: carriedOut,
              processed_by: actorUserId,
            });

            let fromLeave = new Decimal(0);
            let toSalary = new Decimal(0);

            if (days > 0) {
              fromLeave = await this.balancesService.consume(trx, {
                employeeId,
                leaveTypeId: target.id,
                year,
                days: new Decimal(days),
                type: 'conversion_consumption',
                referenceType: 'short_leave_period',
                referenceId: periodId,
                actorUserId,
                reason: 'Converted from accumulated short leaves',
                perDay: true,
              });
              toSalary = new Decimal(days).minus(fromLeave);

              if (toSalary.greaterThan(0)) {
                await this.balancesService.noteDeduction(trx, {
                  employeeId,
                  leaveTypeId: target.id,
                  year,
                  days: toSalary,
                  type: 'conversion_to_salary_deduction',
                  referenceType: 'short_leave_period',
                  referenceId: periodId,
                  actorUserId,
                });

                await this.leavesRepository.insertDeduction(trx, {
                  employee_id: employeeId,
                  branch_id: dto.branch_id,
                  source_type: 'short_leave_conversion',
                  source_id: periodId,
                  period_month: monthStart,
                  days: toSalary.toFixed(2),
                });
              }

              await trx('att_short_leave_periods')
                .withSchema('app')
                .where({ id: periodId })
                .update({
                  deducted_from_leave_days: fromLeave.toFixed(2),
                  salary_deduction_days: toSalary.toFixed(2),
                });
            }

            for (const request of approved) {
              await this.leavesRepository.updateShortLeave(trx, request.id, {
                converted_period: monthStart,
              });
            }

            return {
              result: {
                employee_id: employeeId,
                requested_minutes: requestedMinutes,
                carried_in_minutes: carriedIn,
                converted_days: days,
                deducted_from_leave_days: fromLeave.toFixed(2),
                salary_deduction_days: toSalary.toFixed(2),
                carried_out_minutes: carriedOut,
              },
            };
          },
        );

        if ('skip' in result) {
          skipped.push({ employee_id: employeeId, code: result.skip });
        } else {
          processed.push(result.result);
        }
      } catch {
        skipped.push({ employee_id: employeeId, code: 'FAILED' });
      }
    }

    return { period: dto.period, processed, skipped };
  }

  /* ------------------------------ helpers ------------------------- */

  private previousMonth(monthStart: string): string {
    const value = new Date(`${monthStart}T00:00:00Z`);
    value.setUTCMonth(value.getUTCMonth() - 1);

    return value.toISOString().slice(0, 10);
  }

  /*
   * NTF: close the open approval for everybody, then tell the next
   * approver (branch manager) or the employee.
   */
  private async notifyShort(
    trx: Parameters<LeavesRepository['findLeaveRequest']>[1],
    request: ShortLeaveRequest,
    actorUserId: string,
    outcome: 'pending_manager' | 'approved' | 'rejected',
    reason: string | null | undefined,
  ): Promise<void> {
    const db = trx ?? this.attendanceRepository.knex;
    const entity = {
      kind: 'short_leave_request',
      id: request.id,
      label: request.request_date,
    };

    await this.notifications.resolve(db, entity);

    const employee = await this.notifications.employeeInfo(
      db,
      request.employee_id,
    );
    const params = {
      employee_name: employee?.name ?? null,
      date: request.request_date,
      start: request.start_time.slice(0, 5),
      end: request.end_time.slice(0, 5),
    };

    if (outcome === 'pending_manager') {
      await this.notifications.notify(db, {
        type: 'short_leave.pending',
        params: { ...params, step: 'manager' },
        entity,
        branchId: request.branch_id,
        actorUserId,
        recipients: {
          permissions: [
            { code: 'att.short_leave.approve', branchId: request.branch_id },
          ],
        },
        groupKey: `short_leave.pending:manager:${request.branch_id}`,
        dedupeKey: `short_leave.pending:manager:${request.id}`,
      });
      return;
    }

    await this.notifications.notify(db, {
      type:
        outcome === 'approved'
          ? 'short_leave.approved'
          : 'short_leave.rejected',
      params: { ...params, reason: reason?.trim() || null },
      entity,
      branchId: request.branch_id,
      actorUserId,
      recipients: { userIds: [employee?.user_id] },
      dedupeKey: `short_leave.${outcome}:${request.id}`,
    });
  }

  private async assertPeriodOpen(
    employeeId: string,
    date: string,
  ): Promise<void> {
    if (
      await this.leavesRepository.findPeriod(
        this.attendanceRepository.knex,
        employeeId,
        monthOf(date),
      )
    ) {
      throw new ConflictException({
        code: 'PERIOD_ALREADY_PROCESSED',
        message: 'The short leaves of this month were already converted.',
      });
    }
  }

  private async getLocked(
    trx: Parameters<LeavesRepository['findShortLeave']>[1],
    id: string,
  ): Promise<ShortLeaveRequest> {
    const request = await this.leavesRepository.findShortLeave(id, trx);

    if (!request) throw this.notFound();

    return request;
  }

  private async getView(id: string): Promise<ShortLeaveRequestView> {
    const view = await this.leavesRepository.findShortLeaveView(id);

    if (!view) throw this.notFound();

    return view;
  }

  private async recomputeDay(request: ShortLeaveRequest): Promise<void> {
    await this.attendanceRepository.knex.transaction(async (trx) => {
      await this.attendanceRepository.lockEmployee(trx, request.employee_id);
      await this.summaryService.computeDay(
        trx,
        request.employee_id,
        request.request_date,
      );
    });
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'SHORT_LEAVE_NOT_FOUND',
      message: 'Short leave request was not found.',
    });
  }
}
