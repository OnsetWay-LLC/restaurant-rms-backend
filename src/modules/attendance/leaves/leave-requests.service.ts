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
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import type { AuthorizationAssignment } from '../../../auth/authorization/authorization.types';

import { NotificationsService } from '../../notifications/notifications.service';

import { assertDifferentApprover } from '../approval-sod';
import { AttendanceRepository } from '../attendance.repository';
import {
  AttendanceSummaryService,
  DEFAULT_SETTINGS,
} from '../attendance-summary.service';
import type { AttEmployeeRow } from '../attendance.types';

import { CreateLeaveRequestDto } from './dto/create-leave-request.dto';
import { DecisionDto } from './dto/decision.dto';
import { ListLeaveRequestsQueryDto } from './dto/list-leave-requests-query.dto';

import { LeaveBalancesService } from './leave-balances.service';
import {
  assertCanActForOthers,
  assertNotOwn,
  daysByMonth,
  invalidStatus,
  leaveDays,
} from './leaves.helpers';
import { LeavesRepository } from './leaves.repository';
import type { LeaveRequest, LeaveRequestView, LeaveType } from './leaves.types';

export interface Actor {
  userId: string;
  assignments: AuthorizationAssignment[];
}

export interface BalancePreview {
  available_days: string;
  covered_days: string;
  excess_days: string;
  excess_becomes: 'salary_deduction' | 'not_allowed' | null;
}

/*
 * FR-ATT-019 / 020 — leave requests.
 * pending_hr → (HR) → pending_manager → (branch manager) → approved.
 * The balance is used only at the final approval (BR-ATT-30). Above
 * the balance: the excess becomes a salary deduction, with the extra
 * permission att.leave_request.approve_excess (BR-ATT-31).
 */
@Injectable()
export class LeaveRequestsService {
  constructor(
    private readonly leavesRepository: LeavesRepository,
    private readonly attendanceRepository: AttendanceRepository,
    private readonly balancesService: LeaveBalancesService,
    private readonly summaryService: AttendanceSummaryService,
    private readonly notifications: NotificationsService,
  ) {}

  async create(
    dto: CreateLeaveRequestDto,
    actor: Actor,
  ): Promise<LeaveRequestView & { balance_preview: BalancePreview }> {
    const employee = await this.resolveEmployee(
      dto.employee_id,
      actor,
      'att.leave_request.hr_approve',
    );
    const type = await this.balancesService.getActiveType(dto.leave_type_id);
    const days = await this.countDays(
      employee,
      type,
      dto.start_date,
      dto.end_date,
    );

    if (
      await this.leavesRepository.hasLeaveOverlap(
        employee.id,
        dto.start_date,
        dto.end_date,
      )
    ) {
      throw new ConflictException({
        code: 'LEAVE_DATE_OVERLAP',
        message: 'There is already a leave on these dates.',
      });
    }

    const id = await this.leavesRepository.insertLeaveRequest({
      employee_id: employee.id,
      branch_id: employee.branch_id,
      leave_type_id: type.id,
      start_date: dto.start_date,
      end_date: dto.end_date,
      days_count: days.length,
      reason: dto.reason?.trim() || null,
      created_by: actor.userId,
    });

    /*
     * NTF: the HR of the branch (or restaurant-wide) has a new request.
     */
    await this.notifications.notifySafe({
      type: 'leave.pending_hr',
      params: {
        employee_name: employee.full_name,
        leave_type_name: type.name,
        from: dto.start_date,
        to: dto.end_date,
        days: days.length.toFixed(2),
      },
      entity: { kind: 'leave_request', id, label: type.name },
      branchId: employee.branch_id,
      actorUserId: actor.userId,
      recipients: {
        permissions: [
          {
            code: 'att.leave_request.hr_approve',
            branchId: employee.branch_id,
          },
        ],
      },
      groupKey: `leave.pending_hr:${employee.branch_id}`,
      dedupeKey: `leave.pending_hr:${id}`,
    });

    return this.getWithPreview(id);
  }

  async list(
    query: ListLeaveRequestsQueryDto,
    scope: DataScope | null,
    employeeId?: string,
  ): Promise<{
    items: LeaveRequestView[];
    total: number;
    page: number;
    limit: number;
  }> {
    if (query.branch_id && scope) assertBranchInScope(scope, query.branch_id);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { items, total } = await this.leavesRepository.listLeaveRequests(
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

  async getOne(
    id: string,
    scope: DataScope,
  ): Promise<LeaveRequestView & { balance_preview: BalancePreview }> {
    const view = await this.getWithPreview(id);

    assertBranchInScope(scope, view.branch_id);

    return view;
  }

  /*
   * Step 1 — HR.
   */
  async hrDecision(
    id: string,
    dto: DecisionDto,
    actor: Actor,
    scope: DataScope,
  ): Promise<LeaveRequestView & { balance_preview: BalancePreview }> {
    const actorEmployeeId =
      await this.attendanceRepository.findEmployeeIdByUser(actor.userId);

    await this.attendanceRepository.knex.transaction(async (trx) => {
      const request = await this.getLocked(trx, id);

      assertBranchInScope(scope, request.branch_id);
      assertNotOwn(actorEmployeeId, request.employee_id);

      if (request.status !== 'pending_hr') {
        throw invalidStatus(request.status, ['pending_hr']);
      }

      await this.leavesRepository.updateLeaveRequest(
        trx,
        id,
        dto.decision === 'approve'
          ? {
              status: 'pending_manager',
              hr_decided_by: actor.userId,
              hr_decided_at: new Date(),
            }
          : {
              status: 'rejected',
              hr_decided_by: actor.userId,
              hr_decided_at: new Date(),
              rejection_reason: (dto.reason ?? '').trim(),
            },
      );

      await this.notifyDecision(
        trx,
        request,
        actor.userId,
        dto.decision === 'approve' ? 'pending_manager' : 'rejected',
        dto.reason,
      );
    });

    return this.getWithPreview(id);
  }

  /*
   * Step 2 — branch manager (final). Uses the balance.
   */
  async managerDecision(
    id: string,
    dto: DecisionDto,
    actor: Actor,
    scope: DataScope,
  ): Promise<LeaveRequestView & { balance_preview: BalancePreview }> {
    const actorEmployeeId =
      await this.attendanceRepository.findEmployeeIdByUser(actor.userId);

    const range = await this.attendanceRepository.knex.transaction(
      async (trx): Promise<LeaveRequest | null> => {
        const request = await this.getLocked(trx, id);

        assertBranchInScope(scope, request.branch_id);
        assertNotOwn(actorEmployeeId, request.employee_id);

        if (request.status !== 'pending_manager') {
          throw invalidStatus(request.status, ['pending_manager']);
        }

        /* G1: the manager stage is done by someone other than the HR stage */
        await assertDifferentApprover(trx, request.hr_decided_by, actor.userId);

        if (dto.decision === 'reject') {
          await this.leavesRepository.updateLeaveRequest(trx, id, {
            status: 'rejected',
            manager_decided_by: actor.userId,
            manager_decided_at: new Date(),
            rejection_reason: (dto.reason ?? '').trim(),
          });
          await this.notifyDecision(
            trx,
            request,
            actor.userId,
            'rejected',
            dto.reason,
          );
          return null;
        }

        await this.summaryService.assertOpen(trx, request.employee_id, [
          request.start_date,
          request.end_date,
        ]);

        await this.attendanceRepository.lockEmployee(trx, request.employee_id);

        const type = (await this.leavesRepository.findType(
          request.leave_type_id,
          trx,
        )) as LeaveType;
        const employee = (await this.attendanceRepository.findEmployee(
          request.employee_id,
          trx,
        )) as AttEmployeeRow;
        const days = await this.countDays(
          employee,
          type,
          request.start_date,
          request.end_date,
          false,
        );
        const year = Number(request.start_date.slice(0, 4));
        const total = new Decimal(days.length);

        let covered = new Decimal(0);
        let excess = new Decimal(0);

        if (type.is_paid) {
          const available = await this.balancesService.availableDays(
            employee.id,
            type.id,
            year,
          );

          covered = Decimal.max(0, Decimal.min(available, total));
          excess = total.minus(covered);

          if (excess.greaterThan(0)) {
            if (!type.allow_excess_as_deduction) {
              throw new UnprocessableEntityException({
                code: 'EXCESS_NOT_ALLOWED',
                message: `Only ${available.toFixed(2)} day(s) are available for this leave type.`,
                available_days: available.toFixed(2),
              });
            }

            if (!dto.confirm_excess_deduction) {
              throw new UnprocessableEntityException({
                code: 'EXCESS_CONFIRMATION_REQUIRED',
                message: `${excess.toFixed(2)} day(s) are above the balance and will be deducted from the salary. Send confirm_excess_deduction: true.`,
                covered_days: covered.toFixed(2),
                excess_days: excess.toFixed(2),
              });
            }

            if (
              !hasPermissionForBranch(
                actor.assignments,
                'att.leave_request.approve_excess',
                request.branch_id,
              )
            ) {
              throw new ForbiddenException({
                code: 'EXCESS_APPROVAL_REQUIRES_ADDITIONAL_PERMISSION',
                message:
                  'Approving a leave above the balance needs att.leave_request.approve_excess.',
              });
            }
          }

          if (covered.greaterThan(0)) {
            covered = await this.balancesService.consume(trx, {
              employeeId: employee.id,
              leaveTypeId: type.id,
              year,
              days: covered,
              type: 'consumption',
              referenceType: 'leave_request',
              referenceId: id,
              actorUserId: actor.userId,
            });
            excess = total.minus(covered);
          }
        }

        /*
         * Unpaid leave: every day is deducted. Paid: the last excess days.
         */
        const deductedDays = type.is_paid
          ? days.slice(days.length - excess.toNumber())
          : days;

        if (deductedDays.length > 0) {
          const sourceType = type.is_paid ? 'leave_excess' : 'unpaid_leave';

          await this.balancesService.noteDeduction(trx, {
            employeeId: employee.id,
            leaveTypeId: type.id,
            year,
            days: new Decimal(deductedDays.length),
            type: type.is_paid
              ? 'excess_to_salary_deduction'
              : 'unpaid_to_salary_deduction',
            referenceType: 'leave_request',
            referenceId: id,
            actorUserId: actor.userId,
          });

          for (const [month, count] of daysByMonth(deductedDays)) {
            await this.leavesRepository.insertDeduction(trx, {
              employee_id: employee.id,
              branch_id: request.branch_id,
              source_type: sourceType,
              source_id: id,
              period_month: month,
              days: count,
            });
          }
        }

        await this.leavesRepository.updateLeaveRequest(trx, id, {
          status: 'approved',
          manager_decided_by: actor.userId,
          manager_decided_at: new Date(),
          days_count: days.length,
          covered_days: covered.toFixed(2),
          excess_days: type.is_paid ? excess.toFixed(2) : '0',
        });

        await this.notifyDecision(
          trx,
          request,
          actor.userId,
          'approved',
          null,
          {
            days: days.length,
            excess: type.is_paid ? excess.toFixed(2) : '0',
          },
        );

        return request;
      },
    );

    if (range) await this.recomputeRange(range);

    return this.getWithPreview(id);
  }

  /*
   * Pending: the employee (or HR). Approved and not started: the
   * employee or HR; the balance comes back, pending deductions are
   * cancelled.
   */
  async cancel(
    id: string,
    actor: Actor,
  ): Promise<LeaveRequestView & { balance_preview: BalancePreview }> {
    const actorEmployeeId =
      await this.attendanceRepository.findEmployeeIdByUser(actor.userId);

    const range = await this.attendanceRepository.knex.transaction(
      async (trx): Promise<LeaveRequest | null> => {
        const request = await this.getLocked(trx, id);
        const isOwn = actorEmployeeId === request.employee_id;

        if (!isOwn) {
          assertCanActForOthers(
            actor.assignments,
            'att.leave_request.hr_approve',
            request.branch_id,
          );
        }

        if (
          request.status === 'pending_hr' ||
          request.status === 'pending_manager'
        ) {
          await this.leavesRepository.updateLeaveRequest(trx, id, {
            status: 'cancelled',
            cancelled_by: actor.userId,
            cancelled_at: new Date(),
          });
          await this.notifications.resolve(trx, {
            kind: 'leave_request',
            id,
          });
          return null;
        }

        if (request.status !== 'approved') {
          throw invalidStatus(request.status, [
            'pending_hr',
            'pending_manager',
            'approved',
          ]);
        }

        await this.summaryService.assertOpen(trx, request.employee_id, [
          request.start_date,
          request.end_date,
        ]);

        const branch = await this.attendanceRepository.findBranch(
          request.branch_id,
        );
        const today = await this.attendanceRepository.localDate(
          new Date(),
          branch?.timezone_code ?? 'UTC',
        );

        if (request.start_date <= today) {
          throw new ConflictException({
            code: 'LEAVE_ALREADY_STARTED',
            message: 'A leave that already started cannot be cancelled.',
          });
        }

        const sourceType =
          Number(request.excess_days) > 0 ? 'leave_excess' : 'unpaid_leave';

        if (
          (await this.leavesRepository.countAppliedDeductions(
            trx,
            sourceType,
            id,
          )) > 0
        ) {
          throw new ConflictException({
            code: 'DEDUCTION_ALREADY_APPLIED',
            message:
              'The salary deduction of this leave was already used in a payroll.',
          });
        }

        await this.attendanceRepository.lockEmployee(trx, request.employee_id);

        await this.balancesService.restore(trx, {
          employeeId: request.employee_id,
          leaveTypeId: request.leave_type_id,
          year: Number(request.start_date.slice(0, 4)),
          days: new Decimal(request.covered_days),
          referenceType: 'leave_request',
          referenceId: id,
          actorUserId: actor.userId,
        });

        await this.leavesRepository.cancelDeductions(trx, 'leave_excess', id);
        await this.leavesRepository.cancelDeductions(trx, 'unpaid_leave', id);

        await this.leavesRepository.updateLeaveRequest(trx, id, {
          status: 'cancelled',
          cancelled_by: actor.userId,
          cancelled_at: new Date(),
        });

        return request;
      },
    );

    if (range) await this.recomputeRange(range);

    return this.getWithPreview(id);
  }

  /* ------------------------------ helpers ------------------------- */

  /*
   * NTF: close the pending task for every approver, then tell the next
   * approver or the employee.
   */
  private async notifyDecision(
    trx: Parameters<LeavesRepository['findLeaveRequest']>[1],
    request: LeaveRequest,
    actorUserId: string,
    outcome: 'pending_manager' | 'approved' | 'rejected',
    reason: string | null | undefined,
    approved?: { days: number; excess: string },
  ): Promise<void> {
    const db = trx ?? this.attendanceRepository.knex;
    const entity = { kind: 'leave_request', id: request.id };

    await this.notifications.resolve(db, entity);

    const employee = await this.attendanceRepository.findEmployee(
      request.employee_id,
      db,
    );
    const type = await this.leavesRepository.findType(
      request.leave_type_id,
      db,
    );
    const params = {
      employee_name: employee?.full_name ?? null,
      leave_type_name: type?.name ?? null,
      from: request.start_date,
      to: request.end_date,
      days: Number(approved?.days ?? request.days_count).toFixed(2),
    };
    const label = type?.name ?? null;

    if (outcome === 'pending_manager') {
      await this.notifications.notify(db, {
        type: 'leave.pending_manager',
        params: { ...params, is_excess: false },
        entity: { ...entity, label },
        branchId: request.branch_id,
        actorUserId,
        recipients: {
          permissions: [
            { code: 'att.leave_request.approve', branchId: request.branch_id },
          ],
        },
        groupKey: `leave.pending_manager:${request.branch_id}`,
        dedupeKey: `leave.pending_manager:${request.id}`,
      });
      return;
    }

    const owner = await this.notifications.userOfEmployee(
      db,
      request.employee_id,
    );

    await this.notifications.notify(db, {
      type: outcome === 'approved' ? 'leave.approved' : 'leave.rejected',
      params: { ...params, reason: reason?.trim() || null },
      entity: { ...entity, label },
      branchId: request.branch_id,
      actorUserId,
      recipients: { userIds: [owner] },
      dedupeKey: `leave.${outcome}:${request.id}`,
    });

    if (approved && Number(approved.excess) > 0) {
      await this.notifications.notify(db, {
        type: 'leave.converted_to_deduction',
        params: { ...params, excess_days: approved.excess },
        entity: { ...entity, label },
        branchId: request.branch_id,
        actorUserId,
        recipients: { userIds: [owner] },
        dedupeKey: `leave.converted_to_deduction:${request.id}`,
      });
    }
  }

  async resolveEmployee(
    employeeId: string | undefined,
    actor: Actor,
    hrPermission: string,
  ): Promise<AttEmployeeRow> {
    const ownId = await this.attendanceRepository.findEmployeeIdByUser(
      actor.userId,
    );
    const targetId = employeeId ?? ownId;

    if (!targetId) {
      throw new ForbiddenException({
        code: 'NOT_LINKED_TO_EMPLOYEE',
        message: 'Your user is not linked to an employee file.',
      });
    }

    const employee = await this.attendanceRepository.findEmployee(targetId);

    if (!employee) {
      throw new NotFoundException({
        code: 'EMPLOYEE_NOT_FOUND',
        message: 'Employee was not found.',
      });
    }

    if (targetId !== ownId) {
      assertCanActForOthers(
        actor.assignments,
        hrPermission,
        employee.branch_id,
      );
    }

    if (employee.employment_status === 'terminated') {
      throw new UnprocessableEntityException({
        code: 'EMPLOYEE_TERMINATED',
        message: 'The employee is terminated.',
      });
    }

    return employee;
  }

  /*
   * Working days of the leave (weekly off days excluded unless the
   * type counts them). Validation only when asked.
   */
  private async countDays(
    employee: AttEmployeeRow,
    type: LeaveType,
    from: string,
    to: string,
    validate = true,
  ): Promise<string[]> {
    if (validate) {
      if (to < from) {
        throw new UnprocessableEntityException({
          code: 'INVALID_DATE_RANGE',
          message: 'end_date cannot be before start_date.',
        });
      }

      if (from.slice(0, 4) !== to.slice(0, 4)) {
        throw new UnprocessableEntityException({
          code: 'LEAVE_CROSSES_YEAR',
          message:
            'Split the leave at the end of the year (one request per year).',
        });
      }
    }

    const settings = await this.attendanceRepository.findSettings(
      employee.branch_id,
    );
    const days = leaveDays(
      from,
      to,
      settings?.weekly_off_days ?? DEFAULT_SETTINGS.weekly_off_days,
      type.counts_weekly_off,
    );

    if (validate) {
      if (days.length === 0) {
        throw new UnprocessableEntityException({
          code: 'NO_WORKING_DAYS',
          message: 'The selected dates are all weekly off days.',
        });
      }

      if (
        type.max_consecutive_days &&
        days.length > type.max_consecutive_days
      ) {
        throw new UnprocessableEntityException({
          code: 'EXCEEDS_MAX_CONSECUTIVE_DAYS',
          message: `This leave type allows at most ${type.max_consecutive_days} day(s) at once.`,
        });
      }
    }

    return days;
  }

  private async getLocked(
    trx: Parameters<LeavesRepository['findLeaveRequest']>[1],
    id: string,
  ): Promise<LeaveRequest> {
    const request = await this.leavesRepository.findLeaveRequest(id, trx);

    if (!request) {
      throw new NotFoundException({
        code: 'LEAVE_REQUEST_NOT_FOUND',
        message: 'Leave request was not found.',
      });
    }

    return request;
  }

  private async getWithPreview(
    id: string,
  ): Promise<LeaveRequestView & { balance_preview: BalancePreview }> {
    const view = await this.leavesRepository.findLeaveRequestView(id);

    if (!view) {
      throw new NotFoundException({
        code: 'LEAVE_REQUEST_NOT_FOUND',
        message: 'Leave request was not found.',
      });
    }

    return { ...view, balance_preview: await this.preview(view) };
  }

  /*
   * What the final approval would do (shown to HR / manager before
   * deciding — FR-ATT-020).
   */
  private async preview(view: LeaveRequestView): Promise<BalancePreview> {
    if (
      view.status === 'approved' ||
      view.status === 'rejected' ||
      view.status === 'cancelled'
    ) {
      return {
        available_days: (
          await this.balancesService.availableDays(
            view.employee_id,
            view.leave_type_id,
            Number(view.start_date.slice(0, 4)),
          )
        ).toFixed(2),
        covered_days: new Decimal(view.covered_days).toFixed(2),
        excess_days: new Decimal(view.excess_days).toFixed(2),
        excess_becomes:
          Number(view.excess_days) > 0 ? 'salary_deduction' : null,
      };
    }

    const type = (await this.leavesRepository.findType(
      view.leave_type_id,
    )) as LeaveType;
    const total = new Decimal(view.days_count);

    if (!type.is_paid) {
      return {
        available_days: '0.00',
        covered_days: '0.00',
        excess_days: total.toFixed(2),
        excess_becomes: 'salary_deduction',
      };
    }

    const available = await this.balancesService.availableDays(
      view.employee_id,
      view.leave_type_id,
      Number(view.start_date.slice(0, 4)),
    );
    const covered = Decimal.max(0, Decimal.min(available, total));
    const excess = total.minus(covered);

    return {
      available_days: available.toFixed(2),
      covered_days: covered.toFixed(2),
      excess_days: excess.toFixed(2),
      excess_becomes: excess.greaterThan(0)
        ? type.allow_excess_as_deduction
          ? 'salary_deduction'
          : 'not_allowed'
        : null,
    };
  }

  /*
   * Daily summaries of the leave days up to today.
   */
  private async recomputeRange(request: LeaveRequest): Promise<void> {
    const branch = await this.attendanceRepository.findBranch(
      request.branch_id,
    );
    const today = await this.attendanceRepository.localDate(
      new Date(),
      branch?.timezone_code ?? 'UTC',
    );
    const last = request.end_date < today ? request.end_date : today;

    for (const day of leaveDays(request.start_date, last, [], true)) {
      await this.attendanceRepository.knex.transaction(async (trx) => {
        await this.attendanceRepository.lockEmployee(trx, request.employee_id);
        await this.summaryService.computeDay(trx, request.employee_id, day);
      });
    }
  }
}
