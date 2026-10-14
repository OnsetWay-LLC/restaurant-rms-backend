import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { NotificationsService } from '../../notifications/notifications.service';
import { AttendanceRepository } from '../attendance.repository';
import { AttendanceSummaryService } from '../attendance-summary.service';
import { addDays, assertRange } from '../attendance.utils';
import { LeaveBalancesService } from '../leaves/leave-balances.service';
import { LeavesRepository } from '../leaves/leaves.repository';
import { monthOf } from '../leaves/leaves.helpers';

import { ListAbsencesQueryDto } from './dto/list-absences-query.dto';
import { RunAbsencesDto } from './dto/run-absences.dto';
import { VoidAbsenceDto } from './dto/void-absence.dto';

import { DisciplineRepository } from './discipline.repository';
import type { AbsenceRecordView } from './discipline.types';

/*
 * BR / FR-ATT-023 — 3 absences in a row → the employee needs review.
 */
const CONSECUTIVE_ALERT = 3;

/*
 * FR-ATT-023 — unauthorized absence.
 * A day with a planned shift, no punch, no approved leave and no
 * pending correction becomes an absence. Project decision: it uses one
 * day of the annual leave (conversion target); without balance it is
 * a salary deduction. A pending correction postpones the day.
 * Run by hand until a scheduler exists (days before today only).
 */
@Injectable()
export class AbsencesService {
  constructor(
    private readonly disciplineRepository: DisciplineRepository,
    private readonly attendanceRepository: AttendanceRepository,
    private readonly leavesRepository: LeavesRepository,
    private readonly balancesService: LeaveBalancesService,
    private readonly summaryService: AttendanceSummaryService,
    private readonly notifications: NotificationsService,
  ) {}

  async run(
    dto: RunAbsencesDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<{
    created: number;
    voided: number;
    postponed: { employee_id: string; work_date: string; code: string }[];
    needs_review: { employee_id: string; consecutive_days: number }[];
  }> {
    assertBranchInScope(scope, dto.branch_id);
    assertRange(dto.date_from, dto.date_to);

    const branch = await this.attendanceRepository.findBranch(dto.branch_id);
    const today = await this.attendanceRepository.localDate(
      new Date(),
      branch?.timezone_code ?? 'UTC',
    );
    const last = dto.date_to < today ? dto.date_to : addDays(today, -1);
    const target = await this.leavesRepository.findConversionTarget();

    let created = 0;
    let voided = 0;
    const postponed: {
      employee_id: string;
      work_date: string;
      code: string;
    }[] = [];
    const touched = new Map<string, string>();

    if (dto.date_from > last) {
      return { created, voided, postponed, needs_review: [] };
    }

    /*
     * 1) Absences that are no longer valid (punch or leave added).
     */
    for (const absence of await this.disciplineRepository.listActiveAbsences(
      dto.branch_id,
      dto.date_from,
      last,
    )) {
      const punches = await this.attendanceRepository.listDayPunches(
        absence.employee_id,
        absence.work_date,
      );
      const leave = await this.attendanceRepository.findApprovedLeaveOn(
        this.attendanceRepository.knex,
        absence.employee_id,
        absence.work_date,
      );

      if (punches.length > 0 || leave) {
        const done = await this.voidOne(
          absence.id,
          'Attendance or leave found',
          actorUserId,
          true,
        );
        if (done) voided += 1;
      }
    }

    /*
     * 2) New absences.
     */
    const candidates = await this.disciplineRepository.listAbsenceCandidates(
      dto.branch_id,
      dto.date_from,
      last,
    );

    for (const day of candidates) {
      const outcome = await this.attendanceRepository.knex.transaction(
        async (trx) => {
          await this.attendanceRepository.lockEmployee(trx, day.employee_id);

          if (
            await this.attendanceRepository.isMonthLocked(
              trx,
              day.employee_id,
              day.work_date,
            )
          ) {
            return 'PERIOD_LOCKED';
          }

          if (
            await this.disciplineRepository.findActiveAbsence(
              trx,
              day.employee_id,
              day.work_date,
            )
          ) {
            return 'EXISTS';
          }

          if (
            await this.attendanceRepository.findApprovedLeaveOn(
              trx,
              day.employee_id,
              day.work_date,
            )
          ) {
            return 'ON_LEAVE';
          }

          if (
            await this.disciplineRepository.hasPendingCorrection(
              day.employee_id,
              day.work_date,
            )
          ) {
            return 'PENDING_CORRECTION';
          }

          const id = await this.disciplineRepository.insertAbsence(trx, {
            employee_id: day.employee_id,
            branch_id: dto.branch_id,
            work_date: day.work_date,
            shift_assignment_id: day.shift_assignment_id,
            leave_type_id: target?.id ?? null,
            created_by: actorUserId,
          });
          const absent = await this.notifications.employeeInfo(
            trx,
            day.employee_id,
          );

          await this.notifications.notify(trx, {
            type: 'attendance.absence_recorded',
            params: { date: day.work_date },
            entity: { kind: 'absence', id, label: day.work_date },
            branchId: dto.branch_id,
            actorUserId,
            recipients: { userIds: [absent?.user_id] },
            dedupeKey: `attendance.absence_recorded:${id}`,
          });

          let fromLeave = new Decimal(0);

          if (target) {
            fromLeave = await this.balancesService.consume(trx, {
              employeeId: day.employee_id,
              leaveTypeId: target.id,
              year: Number(day.work_date.slice(0, 4)),
              days: new Decimal(1),
              type: 'absence_consumption',
              referenceType: 'absence',
              referenceId: id,
              actorUserId,
              reason: `Unauthorized absence ${day.work_date}`,
            });
          }

          const toSalary = new Decimal(1).minus(fromLeave);

          if (toSalary.greaterThan(0)) {
            if (target) {
              await this.balancesService.noteDeduction(trx, {
                employeeId: day.employee_id,
                leaveTypeId: target.id,
                year: Number(day.work_date.slice(0, 4)),
                days: toSalary,
                type: 'absence_to_salary_deduction',
                referenceType: 'absence',
                referenceId: id,
                actorUserId,
              });
            }

            await this.leavesRepository.insertDeduction(trx, {
              employee_id: day.employee_id,
              branch_id: dto.branch_id,
              source_type: 'absence',
              source_id: id,
              period_month: monthOf(day.work_date),
              days: toSalary.toFixed(2),
            });
          }

          await this.disciplineRepository.updateAbsence(trx, id, {
            deducted_leave_days: fromLeave.toFixed(2),
            salary_deduction_days: toSalary.toFixed(2),
          });

          await this.summaryService.computeDay(
            trx,
            day.employee_id,
            day.work_date,
          );

          return 'CREATED';
        },
      );

      if (outcome === 'CREATED') {
        created += 1;
        const latest = touched.get(day.employee_id);
        if (!latest || day.work_date > latest)
          touched.set(day.employee_id, day.work_date);
      } else if (
        outcome === 'PENDING_CORRECTION' ||
        outcome === 'PERIOD_LOCKED'
      ) {
        postponed.push({
          employee_id: day.employee_id,
          work_date: day.work_date,
          code: outcome,
        });
      }
    }

    const needsReview: { employee_id: string; consecutive_days: number }[] = [];

    for (const [employeeId, date] of touched) {
      const streak = await this.disciplineRepository.consecutiveAbsences(
        employeeId,
        date,
      );

      if (streak >= CONSECUTIVE_ALERT) {
        needsReview.push({ employee_id: employeeId, consecutive_days: streak });
      }
    }

    return { created, voided, postponed, needs_review: needsReview };
  }

  async list(
    query: ListAbsencesQueryDto,
    scope: DataScope,
  ): Promise<{
    items: AbsenceRecordView[];
    total: number;
    page: number;
    limit: number;
  }> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { items, total } = await this.disciplineRepository.listAbsences(
      {
        branch_id: query.branch_id,
        employee_id: query.employee_id,
        date_from: query.date_from,
        date_to: query.date_to,
        include_voided: query.include_voided ?? false,
        limit,
        offset: (page - 1) * limit,
      },
      scope,
    );

    return { items, total, page, limit };
  }

  /*
   * An excuse: the leave day comes back, a pending salary deduction
   * is cancelled.
   */
  async voidAbsence(
    id: string,
    dto: VoidAbsenceDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<AbsenceRecordView> {
    const absence = await this.disciplineRepository.findAbsenceView(id);

    if (!absence) throw this.notFound();

    assertBranchInScope(scope, absence.branch_id);

    if (absence.voided_at) {
      throw new ConflictException({
        code: 'ABSENCE_ALREADY_VOIDED',
        message: 'This absence was already voided.',
      });
    }

    await this.voidOne(id, dto.reason.trim(), actorUserId, false);

    return (await this.disciplineRepository.findAbsenceView(
      id,
    )) as AbsenceRecordView;
  }

  private async voidOne(
    id: string,
    reason: string,
    actorUserId: string,
    quiet: boolean,
  ): Promise<boolean> {
    return this.attendanceRepository.knex.transaction(async (trx) => {
      const absence = await this.disciplineRepository.findAbsence(trx, id);

      if (!absence || absence.voided_at) return false;

      if (
        await this.attendanceRepository.isMonthLocked(
          trx,
          absence.employee_id,
          absence.work_date,
        )
      ) {
        if (quiet) return false;
        await this.summaryService.assertOpen(trx, absence.employee_id, [
          absence.work_date,
        ]);
      }

      if (
        (await this.leavesRepository.countAppliedDeductions(
          trx,
          'absence',
          id,
        )) > 0
      ) {
        if (quiet) return false;
        throw new ConflictException({
          code: 'DEDUCTION_ALREADY_APPLIED',
          message:
            'The salary deduction of this absence was already used in a payroll.',
        });
      }

      await this.attendanceRepository.lockEmployee(trx, absence.employee_id);

      if (absence.leave_type_id && Number(absence.deducted_leave_days) > 0) {
        await this.balancesService.restore(trx, {
          employeeId: absence.employee_id,
          leaveTypeId: absence.leave_type_id,
          year: Number(absence.work_date.slice(0, 4)),
          days: new Decimal(absence.deducted_leave_days),
          referenceType: 'absence',
          referenceId: id,
          actorUserId,
          reason: `Absence voided: ${reason}`,
        });
      }

      await this.leavesRepository.cancelDeductions(trx, 'absence', id);
      await this.disciplineRepository.updateAbsence(trx, id, {
        voided_at: new Date(),
        voided_by: actorUserId,
        void_reason: reason.slice(0, 500),
      });

      await this.summaryService.computeDay(
        trx,
        absence.employee_id,
        absence.work_date,
      );

      return true;
    });
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'ABSENCE_NOT_FOUND',
      message: 'Absence was not found.',
    });
  }
}
