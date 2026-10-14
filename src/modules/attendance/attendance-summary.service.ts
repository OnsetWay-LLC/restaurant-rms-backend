import { ConflictException, Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';

import { ListSummariesQueryDto } from './dto/list-summaries-query.dto';
import { RecomputeSummariesDto } from './dto/recompute-summaries.dto';

import { NotificationsService } from '../notifications/notifications.service';

import { AttendanceRepository } from './attendance.repository';
import type {
  BranchSettings,
  CheckIn,
  DailySummaryView,
  DayType,
  Paged,
} from './attendance.types';
import { assertRange, dayOfWeekOf, minutesBetween } from './attendance.utils';

/*
 * Branch values used when the branch has no attendance settings yet.
 */
export const DEFAULT_SETTINGS: Omit<
  BranchSettings,
  'branch_id' | 'updated_by' | 'created_at' | 'updated_at'
> = {
  check_in_mode: 'ip',
  allowed_ips: [],
  center_lat: null,
  center_lng: null,
  radius_meters: 100,
  accuracy_margin_meters: 20,
  late_grace_minutes: 0,
  early_leave_grace_minutes: 0,
  default_standard_minutes: 480,
  weekly_off_days: [5],
  overtime_min_threshold_minutes: 15,
  normal_day_multiplier: '1.50',
  weekly_off_multiplier: '2.00',
  public_holiday_multiplier: '2.00',
};

/*
 * BR-ATT-12 — an open break is closed after 60 minutes.
 */
const OPEN_BREAK_LIMIT_MINUTES = 60;

/*
 * FR-ATT-002 / 006 / 007 / 008 / 009 — daily summary of one employee.
 * Recomputed after every punch, approved correction or recompute call.
 */
@Injectable()
export class AttendanceSummaryService {
  constructor(
    private readonly repository: AttendanceRepository,
    private readonly notifications: NotificationsService,
  ) {}

  async computeDay(
    db: Knex | Knex.Transaction,
    employeeId: string,
    workDate: string,
  ): Promise<void> {
    const employee = await this.repository.findEmployee(employeeId, db);

    if (!employee) return;

    /*
     * An approved monthly sheet freezes its days.
     */
    if (await this.repository.isMonthLocked(db, employeeId, workDate)) return;

    const assignment = await this.repository.findDayAssignment(
      employeeId,
      workDate,
      db,
    );
    const template = assignment
      ? await this.repository.findTemplate(assignment.shift_template_id)
      : undefined;
    const branchId = assignment?.branch_id ?? employee.branch_id;
    const settings = {
      ...DEFAULT_SETTINGS,
      ...((await this.repository.findSettings(branchId)) ?? {}),
    };
    const punches = await this.repository.listDayPunches(
      employeeId,
      workDate,
      db,
    );

    const leave = await this.repository.findApprovedLeaveOn(
      db,
      employeeId,
      workDate,
    );
    const shortLeaveMinutes =
      await this.repository.sumApprovedShortLeaveMinutes(
        db,
        employeeId,
        workDate,
      );

    if (punches.length === 0 && !leave) {
      /*
       * Nothing to summarize yet: no shift, or a shift whose day has
       * not ended (today / future) — not "absent" before the day ends.
       */
      const branch = await this.repository.findBranch(branchId);
      const today = await this.repository.localDate(
        new Date(),
        branch?.timezone_code ?? 'UTC',
      );

      if (!assignment || workDate >= today) {
        await this.repository.deleteDay(db, employeeId, workDate);
        return;
      }
    }

    const flags = new Set<string>();
    const day = this.walkPunches(punches, flags);

    const breakMinutes = Math.round(day.breakMs / 60000);
    const deductedBreak =
      template?.break_type === 'paid'
        ? Math.max(
            0,
            breakMinutes - (template.break_max_minutes ?? breakMinutes),
          )
        : breakMinutes;
    const workedMinutes = Math.round(day.workedMs / 60000);
    const netMinutes = Math.max(0, workedMinutes - deductedBreak);

    const weeklyOff =
      !assignment && settings.weekly_off_days.includes(dayOfWeekOf(workDate));
    const dayType: DayType = weeklyOff ? 'weekly_off' : 'normal_day';
    const standardMinutes =
      weeklyOff || leave
        ? 0
        : (template?.standard_minutes ?? settings.default_standard_minutes);

    let lateMinutes = 0;
    let earlyLeaveMinutes = 0;

    if (assignment && day.firstIn) {
      const grace = template?.late_grace_minutes ?? settings.late_grace_minutes;
      const late = minutesBetween(
        new Date(assignment.planned_start_at),
        day.firstIn,
      );

      lateMinutes = late > grace ? late : 0;
    }

    if (assignment && day.lastOut && !day.stillIn) {
      const grace =
        template?.early_leave_grace_minutes ??
        settings.early_leave_grace_minutes;
      const early = minutesBetween(
        day.lastOut,
        new Date(assignment.planned_end_at),
      );

      earlyLeaveMinutes = early > grace ? early : 0;
    }

    if (assignment && punches.length === 0 && !leave) {
      flags.add('absent');
    }

    if (leave && punches.length > 0) {
      flags.add('worked_on_leave');
    }

    /*
     * An approved short leave covers lateness first, then the early
     * leave of the day.
     */
    if (shortLeaveMinutes > 0) {
      const coveredLate = Math.min(lateMinutes, shortLeaveMinutes);

      lateMinutes -= coveredLate;
      earlyLeaveMinutes = Math.max(
        0,
        earlyLeaveMinutes - (shortLeaveMinutes - coveredLate),
      );
    }

    const extra = netMinutes - standardMinutes;
    const overtimeMinutes =
      extra > 0 && extra >= settings.overtime_min_threshold_minutes ? extra : 0;

    await this.repository.upsertSummary(db, {
      employee_id: employeeId,
      branch_id: branchId,
      work_date: workDate,
      shift_assignment_id: assignment?.id ?? null,
      planned_start_at: assignment?.planned_start_at ?? null,
      planned_end_at: assignment?.planned_end_at ?? null,
      first_check_in_at: day.firstIn,
      last_check_out_at: day.lastOut,
      standard_minutes: standardMinutes,
      worked_minutes: workedMinutes,
      break_minutes: breakMinutes,
      deducted_break_minutes: deductedBreak,
      net_minutes: netMinutes,
      late_minutes: lateMinutes,
      early_leave_minutes: earlyLeaveMinutes,
      overtime_minutes: overtimeMinutes,
      day_type: dayType,
      status: flags.size > 0 ? 'flagged_for_review' : 'computed',
      flags: [...flags],
      leave_request_id: leave?.id ?? null,
      short_leave_minutes: shortLeaveMinutes,
      computed_at: new Date(),
    });

    await this.syncOvertime(db, {
      employeeId,
      branchId,
      workDate,
      minutes: overtimeMinutes,
      dayType,
      multiplier:
        dayType === 'weekly_off'
          ? settings.weekly_off_multiplier
          : settings.normal_day_multiplier,
    });
  }

  /*
   * 409 PERIOD_LOCKED when one of the dates is in an approved month.
   */
  async assertOpen(
    db: Knex | Knex.Transaction,
    employeeId: string,
    dates: string[],
  ): Promise<void> {
    for (const date of dates) {
      if (await this.repository.isMonthLocked(db, employeeId, date)) {
        throw new ConflictException({
          code: 'PERIOD_LOCKED',
          message: `The attendance of ${date.slice(0, 7)} is approved and locked.`,
          period: date.slice(0, 7),
        });
      }
    }
  }

  async getSummaries(
    query: ListSummariesQueryDto,
    scope: DataScope,
  ): Promise<Paged<DailySummaryView>> {
    assertRange(query.date_from, query.date_to, 93);

    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { items, total } = await this.repository.listSummaries(
      {
        branch_id: query.branch_id,
        employee_id: query.employee_id,
        date_from: query.date_from,
        date_to: query.date_to,
        status: query.status,
        limit,
        offset: (page - 1) * limit,
      },
      scope,
    );

    return { items, total, page, limit };
  }

  /*
   * Rebuilds the summaries of the range: days with an assignment or a
   * punch. Assigned days without punches are flagged "absent".
   */
  async recompute(
    dto: RecomputeSummariesDto,
    scope: DataScope,
  ): Promise<{ recomputed: number }> {
    assertBranchInScope(scope, dto.branch_id);
    assertRange(dto.date_from, dto.date_to);

    const filters = {
      branch_id: dto.branch_id,
      employee_id: dto.employee_id,
      date_from: dto.date_from,
      date_to: dto.date_to,
    };
    const [assigned, punched] = await Promise.all([
      this.repository.listAssignmentDays(filters),
      this.repository.listPunchDays(filters),
    ]);

    const keys = new Map<string, { employee_id: string; work_date: string }>();

    for (const row of [...assigned, ...punched]) {
      keys.set(`${row.employee_id}|${row.work_date}`, row);
    }

    for (const row of keys.values()) {
      await this.repository.knex.transaction(async (trx) => {
        await this.repository.lockEmployee(trx, row.employee_id);
        await this.computeDay(trx, row.employee_id, row.work_date);
      });
    }

    return { recomputed: keys.size };
  }

  /*
   * Pairs the punches of the day:
   * check_in → check_out = worked time; break_start → break_end = break.
   */
  private walkPunches(
    punches: CheckIn[],
    flags: Set<string>,
  ): {
    workedMs: number;
    breakMs: number;
    firstIn: Date | null;
    lastOut: Date | null;
    stillIn: boolean;
  } {
    let workedMs = 0;
    let breakMs = 0;
    let firstIn: Date | null = null;
    let lastOut: Date | null = null;
    let openIn: Date | null = null;
    let openBreak: Date | null = null;

    const closeBreak = (at: Date, auto: boolean) => {
      if (!openBreak) return;

      const limitMs = OPEN_BREAK_LIMIT_MINUTES * 60000;
      let duration = at.getTime() - openBreak.getTime();

      if (auto && duration > limitMs) {
        duration = limitMs;
      }

      breakMs += Math.max(0, duration);
      openBreak = null;
    };

    for (const punch of punches) {
      const at = new Date(punch.occurred_at);

      switch (punch.direction) {
        case 'check_in':
          if (openIn) flags.add('unpaired_punch');
          openIn = at;
          firstIn ??= at;
          break;

        case 'check_out':
          if (!openIn) {
            flags.add('unpaired_punch');
            break;
          }

          if (openBreak) {
            flags.add('break_auto_closed');
            closeBreak(at, true);
          }

          workedMs += at.getTime() - openIn.getTime();
          lastOut = at;
          openIn = null;
          break;

        case 'break_start':
          if (!openIn || openBreak) {
            flags.add('unpaired_punch');
            break;
          }

          openBreak = at;
          break;

        case 'break_end':
          if (!openBreak) {
            flags.add('unpaired_punch');
            break;
          }

          closeBreak(at, false);
          break;
      }
    }

    if (openBreak) {
      flags.add('break_auto_closed');
      closeBreak(
        new Date(openBreak.getTime() + OPEN_BREAK_LIMIT_MINUTES * 60000),
        true,
      );
    }

    if (openIn) {
      flags.add('missing_check_out');
    }

    return { workedMs, breakMs, firstIn, lastOut, stillIn: openIn !== null };
  }

  /*
   * FR-ATT-009 — one overtime record per day; a changed amount goes
   * back to pending approval; no overtime → the record is removed.
   */
  private async syncOvertime(
    db: Knex | Knex.Transaction,
    input: {
      employeeId: string;
      branchId: string;
      workDate: string;
      minutes: number;
      dayType: DayType;
      multiplier: string;
    },
  ): Promise<void> {
    const existing = await this.repository.findDayOvertime(
      db,
      input.employeeId,
      input.workDate,
    );

    if (input.minutes <= 0) {
      if (existing) {
        await this.repository.deleteOvertime(db, existing.id);
        await this.notifications.resolve(db, {
          kind: 'overtime_record',
          id: existing.id,
        });
      }
      return;
    }

    if (!existing) {
      await this.repository.insertOvertime(db, {
        employee_id: input.employeeId,
        branch_id: input.branchId,
        work_date: input.workDate,
        overtime_minutes: input.minutes,
        day_type: input.dayType,
        multiplier: input.multiplier,
      });

      const created = await this.repository.findDayOvertime(
        db,
        input.employeeId,
        input.workDate,
      );

      if (created) {
        const employee = await this.notifications.employeeInfo(
          db,
          input.employeeId,
        );

        await this.notifications.notify(db, {
          type: 'overtime.pending',
          params: {
            employee_name: employee?.name ?? null,
            date: input.workDate,
            minutes: input.minutes,
          },
          entity: {
            kind: 'overtime_record',
            id: created.id,
            label: input.workDate,
          },
          branchId: input.branchId,
          recipients: {
            permissions: [
              { code: 'att.overtime.approve', branchId: input.branchId },
            ],
          },
          groupKey: `overtime.pending:${input.branchId}`,
          dedupeKey: `overtime.pending:${created.id}`,
        });
      }
      return;
    }

    if (
      existing.overtime_minutes !== input.minutes ||
      existing.day_type !== input.dayType
    ) {
      await this.repository.updateOvertime(db, existing.id, {
        overtime_minutes: input.minutes,
        day_type: input.dayType,
        multiplier: input.multiplier,
        status: 'pending_approval',
        approver_id: null,
        decided_at: null,
        rejection_reason: null,
        updated_at: new Date(),
      });
    }
  }
}
