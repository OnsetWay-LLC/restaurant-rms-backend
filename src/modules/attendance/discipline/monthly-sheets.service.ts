import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { NotificationsService } from '../../notifications/notifications.service';
import { assertDifferentApprover } from '../approval-sod';
import { AttendanceRepository } from '../attendance.repository';
import { AttendanceSummaryService } from '../attendance-summary.service';
import type { DailySummaryView } from '../attendance.types';
import { monthOf } from '../leaves/leaves.helpers';

import { ListSheetsQueryDto } from './dto/list-sheets-query.dto';
import { BranchPeriodDto } from './dto/period.dto';

import { DisciplineRepository } from './discipline.repository';
import type {
  MonthlySheet,
  MonthlySheetView,
  PendingItems,
  SheetStatus,
} from './discipline.types';

function monthEnd(monthStart: string): string {
  const d = new Date(`${monthStart}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(0);

  return d.toISOString().slice(0, 10);
}

/*
 * FR-ATT-026 — monthly attendance sheet per employee.
 * draft → (branch manager) manager_approved → (HR) approved = locked:
 * no correction / leave / overtime change in that month any more.
 * Payroll (next phase) reads the approved sheets.
 */
@Injectable()
export class MonthlySheetsService {
  constructor(
    private readonly disciplineRepository: DisciplineRepository,
    private readonly attendanceRepository: AttendanceRepository,
    private readonly summaryService: AttendanceSummaryService,
    private readonly notifications: NotificationsService,
  ) {}

  /*
   * Builds (or refreshes) the draft sheets of the branch; approved
   * sheets stay as they are. The daily summaries are rebuilt first.
   */
  async generate(
    dto: BranchPeriodDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<{ period: string; generated: number; kept_approved: number }> {
    assertBranchInScope(scope, dto.branch_id);

    const monthStart = `${dto.period}-01`;
    const branch = await this.attendanceRepository.findBranch(dto.branch_id);
    const today = await this.attendanceRepository.localDate(
      new Date(),
      branch?.timezone_code ?? 'UTC',
    );

    if (monthStart > today) {
      throw new UnprocessableEntityException({
        code: 'PERIOD_IN_FUTURE',
        message: 'This month has not started yet.',
      });
    }

    const end = monthEnd(monthStart);

    await this.summaryService.recompute(
      {
        branch_id: dto.branch_id,
        date_from: monthStart,
        date_to: end < today ? end : today,
      },
      scope,
    );

    let generated = 0;
    let keptApproved = 0;

    for (const employee of await this.disciplineRepository.listSheetEmployees(
      dto.branch_id,
      monthStart,
    )) {
      const current = await this.disciplineRepository.findSheetFor(
        employee.id,
        monthStart,
      );

      if (current && current.status !== 'draft') {
        keptApproved += 1;
        continue;
      }

      const totals = await this.disciplineRepository.computeTotals(
        employee.id,
        monthStart,
      );

      await this.disciplineRepository.upsertSheet({
        employee_id: employee.id,
        branch_id: dto.branch_id,
        period_month: monthStart,
        ...totals,
        status: 'draft',
        rejection_reason: current?.rejection_reason ?? null,
        generated_by: actorUserId,
        generated_at: new Date(),
      });
      generated += 1;
    }

    if (generated > 0) {
      await this.notifications.notifySafe({
        type: 'monthly_sheet.pending',
        params: {
          period: dto.period,
          branch_name: branch?.name ?? null,
          count: generated,
          step: 'manager',
        },
        entity: {
          kind: 'monthly_sheet_batch',
          id: `${dto.branch_id}:${dto.period}:manager`,
          label: dto.period,
        },
        branchId: dto.branch_id,
        actorUserId,
        recipients: {
          permissions: [
            { code: 'att.monthly_sheet.approve', branchId: dto.branch_id },
          ],
        },
        dedupeKey: `monthly_sheet.pending:manager:${dto.branch_id}:${dto.period}:${Date.now()}`,
      });
    }

    return { period: dto.period, generated, kept_approved: keptApproved };
  }

  list(
    query: ListSheetsQueryDto,
    scope: DataScope,
  ): Promise<MonthlySheetView[]> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    return this.disciplineRepository.listSheets(
      {
        branch_id: query.branch_id,
        employee_id: query.employee_id,
        period_month: `${query.period}-01`,
        status: query.status,
      },
      scope,
    );
  }

  /*
   * The sheet + its days + what is still pending.
   */
  async getOne(
    id: string,
    scope: DataScope,
  ): Promise<
    MonthlySheetView & { days: DailySummaryView[]; pending: PendingItems }
  > {
    const sheet = await this.getView(id);

    assertBranchInScope(scope, sheet.branch_id);

    const days = await this.summaryService.getSummaries(
      {
        employee_id: sheet.employee_id,
        date_from: sheet.period_month,
        date_to: monthEnd(sheet.period_month),
        limit: 100,
      },
      scope,
    );

    return {
      ...sheet,
      days: days.items,
      pending: await this.disciplineRepository.pendingItems(
        sheet.employee_id,
        sheet.period_month,
      ),
    };
  }

  async managerApprove(
    id: string,
    actorUserId: string,
    scope: DataScope,
    reason?: string,
  ): Promise<MonthlySheetView> {
    return this.step(
      id,
      'draft',
      'manager_approved',
      actorUserId,
      scope,
      true,
      reason,
    );
  }

  async hrApprove(
    id: string,
    actorUserId: string,
    scope: DataScope,
    reason?: string,
  ): Promise<MonthlySheetView> {
    return this.step(
      id,
      'manager_approved',
      'approved',
      actorUserId,
      scope,
      false,
      reason,
    );
  }

  /*
   * Back to draft (from either step, not after the final approval).
   */
  async reject(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<MonthlySheetView> {
    const actorEmployeeId =
      await this.attendanceRepository.findEmployeeIdByUser(actorUserId);

    await this.disciplineRepository.knex.transaction(async (trx) => {
      const sheet = await this.disciplineRepository.findSheet(trx, id);

      if (!sheet) throw this.notFound();

      assertBranchInScope(scope, sheet.branch_id);
      this.assertNotOwn(actorEmployeeId, sheet.employee_id);

      if (sheet.status === 'approved' || sheet.status === 'draft') {
        throw this.invalidStatus(sheet.status, ['manager_approved']);
      }

      await this.disciplineRepository.updateSheet(trx, id, {
        status: 'draft',
        manager_approved_by: null,
        manager_approved_at: null,
        rejection_reason: reason.trim(),
      });
    });

    return this.getView(id);
  }

  private async step(
    id: string,
    from: SheetStatus,
    to: SheetStatus,
    actorUserId: string,
    scope: DataScope,
    checks: boolean,
    zeroWorkReason?: string,
  ): Promise<MonthlySheetView> {
    const actorEmployeeId =
      await this.attendanceRepository.findEmployeeIdByUser(actorUserId);

    await this.disciplineRepository.knex.transaction(async (trx) => {
      const sheet = await this.disciplineRepository.findSheet(trx, id);

      if (!sheet) throw this.notFound();

      assertBranchInScope(scope, sheet.branch_id);
      this.assertNotOwn(actorEmployeeId, sheet.employee_id);

      if (sheet.status !== from) {
        throw this.invalidStatus(sheet.status, [from]);
      }

      /* G1: the HR stage is done by someone other than the manager stage */
      if (to === 'approved') {
        await assertDifferentApprover(
          trx,
          sheet.manager_approved_by,
          actorUserId,
        );
      }

      const branch = await this.attendanceRepository.findBranch(
        sheet.branch_id,
      );
      const today = await this.attendanceRepository.localDate(
        new Date(),
        branch?.timezone_code ?? 'UTC',
      );

      if (monthOf(today) <= sheet.period_month) {
        throw new UnprocessableEntityException({
          code: 'PERIOD_NOT_ENDED',
          message: 'The month must be over before approving its sheet.',
        });
      }

      /*
       * Re-check on both steps: totals must be current and complete.
       */
      const totals = await this.disciplineRepository.computeTotals(
        sheet.employee_id,
        sheet.period_month,
      );

      if (totals.incomplete_days > 0) {
        throw new UnprocessableEntityException({
          code: 'INCOMPLETE_DAYS_PRESENT',
          message:
            'Some days have a missing check-out or unpaired punches; fix them with corrections first.',
          incomplete_days: totals.incomplete_days,
        });
      }

      const pending = await this.disciplineRepository.pendingItems(
        sheet.employee_id,
        sheet.period_month,
      );

      if (checks && Object.values(pending).some((count) => Number(count) > 0)) {
        throw new UnprocessableEntityException({
          code: 'PENDING_ITEMS_PRESENT',
          message:
            'Decide the pending corrections, overtime and leaves of the month first.',
          pending,
        });
      }

      /*
       * G1: scheduled days, no day worked, and nothing (approved leave or a
       * recorded absence) explains it -> an explicit reason is needed.
       */
      const unexplainedZero =
        totals.scheduled_days > 0 &&
        totals.worked_days === 0 &&
        totals.absence_days === 0 &&
        new Decimal(totals.paid_leave_days)
          .plus(totals.unpaid_leave_days)
          .isZero();
      const reasonText = (zeroWorkReason ?? '').trim();

      if (unexplainedZero && reasonText === '') {
        throw new UnprocessableEntityException({
          code: 'ZERO_WORKED_DAYS_REASON_REQUIRED',
          message:
            'The employee has scheduled days but no worked day, approved leave or absence this month. Run the absences or send a reason to approve.',
          scheduled_days: totals.scheduled_days,
        });
      }

      await this.disciplineRepository.updateSheet(trx, id, {
        ...totals,
        ...(unexplainedZero
          ? { zero_work_reason: reasonText.slice(0, 500) }
          : {}),
        status: to,
        ...(to === 'manager_approved'
          ? {
              manager_approved_by: actorUserId,
              manager_approved_at: new Date(),
              rejection_reason: null,
            }
          : { hr_approved_by: actorUserId, hr_approved_at: new Date() }),
      });

      await this.notifySheetStep(trx, sheet, to, actorUserId);
    });

    return this.getView(id);
  }

  /*
   * NTF: when the last draft sheet of the branch month is approved by
   * the manager, the managers' task closes and HR gets one; when the
   * last one is approved by HR, HR's task closes. The employee hears
   * that his sheet is ready.
   */
  private async notifySheetStep(
    trx: Knex.Transaction,
    sheet: MonthlySheet,
    to: SheetStatus,
    actorUserId: string,
  ): Promise<void> {
    const period = sheet.period_month.slice(0, 7);
    const from = to === 'manager_approved' ? 'draft' : 'manager_approved';
    const left = await trx
      .from('app.att_monthly_sheets')
      .where({
        branch_id: sheet.branch_id,
        period_month: sheet.period_month,
        status: from,
      })
      .count<{ n: string }[]>('* as n');
    const step = to === 'manager_approved' ? 'manager' : 'hr';

    if (Number(left[0]?.n ?? 0) === 0) {
      await this.notifications.resolve(trx, {
        kind: 'monthly_sheet_batch',
        id: `${sheet.branch_id}:${period}:${step}`,
      });
    }

    if (to === 'manager_approved') {
      const branch = await this.attendanceRepository.findBranch(
        sheet.branch_id,
      );

      await this.notifications.notify(trx, {
        type: 'monthly_sheet.pending',
        params: {
          period,
          branch_name: branch?.name ?? null,
          count: 1,
          step: 'hr',
        },
        entity: {
          kind: 'monthly_sheet_batch',
          id: `${sheet.branch_id}:${period}:hr`,
          label: period,
        },
        branchId: sheet.branch_id,
        actorUserId,
        recipients: {
          permissions: [
            { code: 'att.monthly_sheet.hr_approve', branchId: sheet.branch_id },
          ],
        },
        groupKey: `monthly_sheet.pending:hr:${sheet.branch_id}:${period}`,
        dedupeKey: `monthly_sheet.pending:hr:${sheet.id}`,
      });
      return;
    }

    const employee = await this.notifications.employeeInfo(
      trx,
      sheet.employee_id,
    );

    await this.notifications.notify(trx, {
      type: 'attendance.monthly_sheet_ready',
      params: { period },
      entity: { kind: 'monthly_sheet', id: sheet.id, label: period },
      branchId: sheet.branch_id,
      actorUserId,
      recipients: { userIds: [employee?.user_id] },
      dedupeKey: `attendance.monthly_sheet_ready:${sheet.id}`,
    });
  }

  private async getView(id: string): Promise<MonthlySheetView> {
    const view = await this.disciplineRepository.findSheetView(id);

    if (!view) throw this.notFound();

    return view;
  }

  private assertNotOwn(
    actorEmployeeId: string | null,
    employeeId: string,
  ): void {
    if (actorEmployeeId && actorEmployeeId === employeeId) {
      throw new ForbiddenException({
        code: 'CANNOT_APPROVE_OWN_REQUEST',
        message: 'You cannot approve your own attendance sheet.',
      });
    }
  }

  private invalidStatus(status: string, allowed: string[]): ConflictException {
    return new ConflictException({
      code: 'INVALID_SHEET_STATUS',
      message: `Not allowed while the sheet is ${status}.`,
      status,
      allowed_statuses: allowed,
    });
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'MONTHLY_SHEET_NOT_FOUND',
      message: 'Monthly sheet was not found.',
    });
  }
}
