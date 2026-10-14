import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';

import { BulkShiftAssignmentDto } from './dto/bulk-shift-assignment.dto';
import { CreateShiftAssignmentDto } from './dto/create-shift-assignment.dto';
import { CreateShiftTemplateDto } from './dto/create-shift-template.dto';
import { ListShiftAssignmentsQueryDto } from './dto/list-shift-assignments-query.dto';
import { ListShiftTemplatesQueryDto } from './dto/list-shift-templates-query.dto';
import { UpdateShiftTemplateDto } from './dto/update-shift-template.dto';

import { NotificationsService } from '../notifications/notifications.service';

import { AttendanceRepository } from './attendance.repository';
import { AttendanceSummaryService } from './attendance-summary.service';
import type {
  AttBranchRow,
  AttEmployeeRow,
  ShiftAssignmentView,
  ShiftTemplate,
} from './attendance.types';
import {
  addDays,
  assertRange,
  dayOfWeekOf,
  shiftLength,
} from './attendance.utils';

export interface SkippedAssignment {
  employee_id: string;
  work_date: string | null;
  code: string;
}

/*
 * FR-ATT-005 / FR-HRM-006 — shift templates and the schedule.
 */
@Injectable()
export class AttendanceShiftsService {
  constructor(
    private readonly repository: AttendanceRepository,
    private readonly summaryService: AttendanceSummaryService,
    private readonly notifications: NotificationsService,
  ) {}

  /* ------------------------------ templates ----------------------- */

  async createTemplate(
    dto: CreateShiftTemplateDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<ShiftTemplate> {
    await this.getActiveBranch(dto.branch_id, scope);

    const breakType = dto.break_type ?? 'unpaid';
    const standard = this.resolveStandard(
      dto.start_time,
      dto.end_time,
      breakType,
      dto.break_max_minutes ?? null,
      dto.standard_minutes,
    );

    const id = await this.repository.createTemplate({
      branch_id: dto.branch_id,
      name: dto.name.trim(),
      start_time: dto.start_time,
      end_time: dto.end_time,
      days_of_week: dto.days_of_week ?? [0, 1, 2, 3, 4, 5, 6],
      standard_minutes: standard,
      break_type: breakType,
      break_max_minutes: dto.break_max_minutes ?? null,
      late_grace_minutes: dto.late_grace_minutes ?? null,
      early_leave_grace_minutes: dto.early_leave_grace_minutes ?? null,
      created_by: actorUserId,
    });

    return this.getTemplate(id, scope);
  }

  getTemplates(
    query: ListShiftTemplatesQueryDto,
    scope: DataScope,
  ): Promise<ShiftTemplate[]> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    return this.repository.listTemplates(
      query.branch_id,
      query.include_inactive ?? false,
      scope,
    );
  }

  async getTemplate(id: string, scope: DataScope): Promise<ShiftTemplate> {
    const template = await this.repository.findTemplate(id);

    if (!template) {
      throw new NotFoundException({
        code: 'SHIFT_TEMPLATE_NOT_FOUND',
        message: 'Shift template was not found.',
      });
    }

    assertBranchInScope(scope, template.branch_id);

    return template;
  }

  async updateTemplate(
    id: string,
    dto: UpdateShiftTemplateDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<ShiftTemplate> {
    const current = await this.getTemplate(id, scope);
    const data: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(dto)) {
      if (value !== undefined) data[key] = value;
    }

    if (typeof data.name === 'string') data.name = data.name.trim();

    if (Object.keys(data).length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one field is required.',
      });
    }

    const start = dto.start_time ?? current.start_time;
    const end = dto.end_time ?? current.end_time;
    const breakType = dto.break_type ?? current.break_type;
    const breakMax =
      dto.break_max_minutes !== undefined
        ? dto.break_max_minutes
        : current.break_max_minutes;
    const timesChanged =
      dto.start_time !== undefined ||
      dto.end_time !== undefined ||
      dto.break_type !== undefined ||
      dto.break_max_minutes !== undefined;

    if (dto.standard_minutes !== undefined || timesChanged) {
      data.standard_minutes = this.resolveStandard(
        start,
        end,
        breakType,
        breakMax,
        dto.standard_minutes ??
          (timesChanged ? undefined : current.standard_minutes),
      );
    }

    data.updated_by = actorUserId;
    data.updated_at = new Date();

    await this.repository.updateTemplate(id, data);

    return this.getTemplate(id, scope);
  }

  /* ------------------------------ assignments --------------------- */

  async createAssignment(
    dto: CreateShiftAssignmentDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<ShiftAssignmentView> {
    const template = await this.getActiveTemplate(dto.shift_template_id, scope);
    const branch = await this.getActiveBranch(template.branch_id, scope);
    const employee = await this.getEmployee(dto.employee_id, scope);
    const problem = this.employeeProblem(employee, template, dto.work_date);

    if (problem) {
      throw new UnprocessableEntityException({
        code: problem,
        message: this.problemMessage(problem),
      });
    }

    const id = await this.repository.knex.transaction(async (trx) => {
      await this.repository.lockEmployee(trx, employee.id);

      const result = await this.insertOne(
        trx,
        employee.id,
        template,
        branch,
        dto.work_date,
        actorUserId,
      );

      if (!result.id) {
        throw new ConflictException({
          code: 'SHIFT_OVERLAP',
          message: 'The employee already has a shift at this time (BR-ATT-07).',
        });
      }

      await this.summaryService.computeDay(trx, employee.id, dto.work_date);

      return result.id;
    });

    return this.getAssignment(id, scope);
  }

  /*
   * Creates the shift for every day of the range whose weekday is in
   * the template days; conflicts are skipped and reported.
   */
  async bulkAssign(
    dto: BulkShiftAssignmentDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<{ created: number; skipped: SkippedAssignment[] }> {
    assertRange(dto.date_from, dto.date_to);

    const template = await this.getActiveTemplate(dto.shift_template_id, scope);
    const branch = await this.getActiveBranch(template.branch_id, scope);
    const skipped: SkippedAssignment[] = [];
    let created = 0;

    const dates: string[] = [];

    for (
      let date = dto.date_from;
      date <= dto.date_to;
      date = addDays(date, 1)
    ) {
      if (template.days_of_week.includes(dayOfWeekOf(date))) {
        dates.push(date);
      }
    }

    for (const employeeId of dto.employee_ids) {
      const employee = await this.repository.findEmployee(employeeId);

      if (!employee) {
        skipped.push({
          employee_id: employeeId,
          work_date: null,
          code: 'EMPLOYEE_NOT_FOUND',
        });
        continue;
      }

      assertBranchInScope(scope, employee.branch_id);

      await this.repository.knex.transaction(async (trx) => {
        await this.repository.lockEmployee(trx, employee.id);

        for (const date of dates) {
          const problem = this.employeeProblem(employee, template, date);

          if (problem) {
            skipped.push({
              employee_id: employee.id,
              work_date: date,
              code: problem,
            });
            continue;
          }

          const result = await this.insertOne(
            trx,
            employee.id,
            template,
            branch,
            date,
            actorUserId,
          );

          if (result.id) {
            created += 1;
            await this.summaryService.computeDay(trx, employee.id, date);
          } else {
            skipped.push({
              employee_id: employee.id,
              work_date: date,
              code: 'SHIFT_OVERLAP',
            });
          }
        }
      });
    }

    return { created, skipped };
  }

  async getAssignments(
    query: ListShiftAssignmentsQueryDto,
    scope: DataScope,
  ): Promise<ShiftAssignmentView[]> {
    assertRange(query.date_from, query.date_to);

    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    return this.repository.listAssignments(
      {
        branch_id: query.branch_id,
        employee_id: query.employee_id,
        date_from: query.date_from,
        date_to: query.date_to,
      },
      scope,
    );
  }

  async getAssignment(
    id: string,
    scope: DataScope,
  ): Promise<ShiftAssignmentView> {
    const assignment = await this.repository.findAssignmentView(id);

    if (!assignment) {
      throw new NotFoundException({
        code: 'SHIFT_ASSIGNMENT_NOT_FOUND',
        message: 'Shift assignment was not found.',
      });
    }

    assertBranchInScope(scope, assignment.branch_id);

    return assignment;
  }

  /*
   * Only a shift without attendance can be removed.
   */
  async deleteAssignment(
    id: string,
    scope: DataScope,
  ): Promise<{ deleted: true }> {
    const assignment = await this.getAssignment(id, scope);

    if ((await this.repository.countAssignmentPunches(id)) > 0) {
      throw new ConflictException({
        code: 'ASSIGNMENT_HAS_ATTENDANCE',
        message: 'This shift already has punches; use a correction instead.',
      });
    }

    await this.repository.knex.transaction(async (trx) => {
      await this.repository.lockEmployee(trx, assignment.employee_id);
      await trx('att_shift_assignments')
        .withSchema('app')
        .where({ id })
        .delete();
      await trx('att_daily_summaries')
        .withSchema('app')
        .where({
          employee_id: assignment.employee_id,
          work_date: assignment.work_date,
        })
        .delete();
      await this.summaryService.computeDay(
        trx,
        assignment.employee_id,
        assignment.work_date,
      );
    });

    return { deleted: true };
  }

  /* ------------------------------ helpers ------------------------- */

  private async insertOne(
    trx: Knex.Transaction,
    employeeId: string,
    template: ShiftTemplate,
    branch: AttBranchRow,
    workDate: string,
    actorUserId: string,
  ): Promise<{ id: string | null }> {
    const window = await this.repository.plannedWindow(
      workDate,
      template.start_time,
      template.end_time,
      branch.timezone_code,
    );

    if (
      await this.repository.hasOverlap(
        trx,
        employeeId,
        window.start,
        window.end,
      )
    ) {
      return { id: null };
    }

    const id = await this.repository.insertAssignment(trx, {
      employee_id: employeeId,
      branch_id: template.branch_id,
      shift_template_id: template.id,
      work_date: workDate,
      planned_start_at: window.start,
      planned_end_at: window.end,
      created_by: actorUserId,
    });

    const employee = await this.notifications.employeeInfo(trx, employeeId);

    await this.notifications.notify(trx, {
      type: 'attendance.shift_assigned',
      params: {
        date: workDate,
        start: template.start_time.slice(0, 5),
        end: template.end_time.slice(0, 5),
        shift_name: template.name,
      },
      entity: { kind: 'shift_assignment', id, label: workDate },
      branchId: template.branch_id,
      actorUserId,
      recipients: { userIds: [employee?.user_id] },
      groupKey: `attendance.shift_assigned:${employeeId}`,
      dedupeKey: `attendance.shift_assigned:${id}`,
    });

    return { id };
  }

  /*
   * The employee must work in the template branch and not be
   * terminated on that date.
   */
  private employeeProblem(
    employee: AttEmployeeRow,
    template: ShiftTemplate,
    workDate: string,
  ): string | null {
    if (employee.branch_id !== template.branch_id) {
      return 'TEMPLATE_BRANCH_MISMATCH';
    }

    if (
      employee.employment_status === 'terminated' &&
      (!employee.termination_date || workDate > employee.termination_date)
    ) {
      return 'EMPLOYEE_TERMINATED';
    }

    return null;
  }

  private problemMessage(code: string): string {
    return code === 'TEMPLATE_BRANCH_MISMATCH'
      ? 'The employee does not work in the branch of this shift template.'
      : 'The employee is terminated on this date.';
  }

  /*
   * standard_minutes ≤ shift length; default = length − unpaid break.
   */
  private resolveStandard(
    start: string,
    end: string,
    breakType: string,
    breakMax: number | null,
    requested: number | undefined,
  ): number {
    if (start.slice(0, 5) === end.slice(0, 5)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_SHIFT_TIMES',
        message: 'start_time and end_time cannot be equal.',
      });
    }

    const length = shiftLength(start, end);
    const fallback = length - (breakType === 'unpaid' ? (breakMax ?? 0) : 0);
    const standard = requested ?? fallback;

    if (standard <= 0 || standard > length) {
      throw new UnprocessableEntityException({
        code: 'INVALID_STANDARD_MINUTES',
        message: `standard_minutes must be between 1 and the shift length (${length}).`,
      });
    }

    return standard;
  }

  private async getActiveTemplate(
    id: string,
    scope: DataScope,
  ): Promise<ShiftTemplate> {
    const template = await this.getTemplate(id, scope);

    if (!template.is_active) {
      throw new UnprocessableEntityException({
        code: 'SHIFT_TEMPLATE_INACTIVE',
        message: 'This shift template is inactive.',
      });
    }

    return template;
  }

  private async getActiveBranch(
    branchId: string,
    scope: DataScope,
  ): Promise<AttBranchRow> {
    const branch = await this.repository.findBranch(branchId);

    if (!branch || branch.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found or is inactive.',
      });
    }

    assertBranchInScope(scope, branchId);

    return branch;
  }

  private async getEmployee(
    id: string,
    scope: DataScope,
  ): Promise<AttEmployeeRow> {
    const employee = await this.repository.findEmployee(id);

    if (!employee) {
      throw new NotFoundException({
        code: 'EMPLOYEE_NOT_FOUND',
        message: 'Employee was not found.',
      });
    }

    assertBranchInScope(scope, employee.branch_id);

    return employee;
  }
}
