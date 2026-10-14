import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { Knex } from 'knex';

import { assertBranchInScope } from '../../auth/authorization/data-scope';
import type { DataScope } from '../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../auth/authorization/permission-check';
import type { AuthorizationAssignment } from '../../auth/authorization/authorization.types';

import { CreateCorrectionDto } from './dto/create-correction.dto';
import { ListApprovalsQueryDto } from './dto/list-approvals-query.dto';

import { NotificationsService } from '../notifications/notifications.service';

import { AttendanceRepository } from './attendance.repository';
import { AttendancePunchesService } from './attendance-punches.service';
import { AttendanceSummaryService } from './attendance-summary.service';
import type {
  CorrectionRequest,
  CorrectionRequestView,
  OvertimeRecordView,
  Paged,
} from './attendance.types';
import { addDays, daysBetween } from './attendance.utils';

/*
 * BR-ATT-06 — corrections up to 7 days after the work date.
 */
const CORRECTION_WINDOW_DAYS = 7;

/*
 * FR-ATT-004 — attendance corrections (BR-ATT-05: punches are never
 * edited; an approved correction adds a punch and voids the old one).
 * FR-ATT-009 — overtime approval.
 */
@Injectable()
export class AttendanceApprovalsService {
  constructor(
    private readonly repository: AttendanceRepository,
    private readonly punchesService: AttendancePunchesService,
    private readonly summaryService: AttendanceSummaryService,
    private readonly notifications: NotificationsService,
  ) {}

  /* ------------------------------ corrections --------------------- */

  async createCorrection(
    dto: CreateCorrectionDto,
    userId: string,
    assignments: AuthorizationAssignment[],
  ): Promise<CorrectionRequestView> {
    const employee = await this.punchesService.getMyEmployee(userId);

    if (employee.employment_status === 'terminated') {
      throw new ForbiddenException({
        code: 'EMPLOYEE_NOT_ACTIVE',
        message: 'A terminated employee cannot request corrections.',
      });
    }

    const branch = await this.repository.findBranch(employee.branch_id);
    const today = await this.repository.localDate(
      new Date(),
      branch?.timezone_code ?? 'UTC',
    );

    if (dto.work_date > today) {
      throw new UnprocessableEntityException({
        code: 'INVALID_WORK_DATE',
        message: 'work_date cannot be in the future.',
      });
    }

    if (
      daysBetween(dto.work_date, today) > CORRECTION_WINDOW_DAYS &&
      !hasPermissionForBranch(
        assignments,
        'att.correction.override_window',
        employee.branch_id,
      )
    ) {
      throw new UnprocessableEntityException({
        code: 'CORRECTION_WINDOW_EXPIRED',
        message: `Corrections are allowed up to ${CORRECTION_WINDOW_DAYS} days after the work date.`,
      });
    }

    const requested = new Date(dto.requested_time);
    const requestedDay = await this.repository.localDate(
      requested,
      branch?.timezone_code ?? 'UTC',
    );

    if (
      requested.getTime() > Date.now() ||
      (requestedDay !== dto.work_date &&
        requestedDay !== addDays(dto.work_date, 1))
    ) {
      throw new UnprocessableEntityException({
        code: 'INVALID_REQUESTED_TIME',
        message:
          'requested_time must be on the work date (or the next morning for a night shift) and not in the future.',
      });
    }

    if (dto.check_in_id) {
      const punch = await this.repository.findCheckIn(dto.check_in_id);

      if (
        !punch ||
        punch.employee_id !== employee.id ||
        punch.work_date !== dto.work_date ||
        punch.voided_at
      ) {
        throw new UnprocessableEntityException({
          code: 'CHECK_IN_NOT_FOUND',
          message: 'The punch to correct was not found on this work date.',
        });
      }

      if (await this.repository.hasPendingCorrectionFor(punch.id)) {
        throw new ConflictException({
          code: 'CORRECTION_ALREADY_PENDING',
          message: 'This punch already has a pending correction.',
        });
      }
    }

    const id = await this.repository.insertCorrection({
      employee_id: employee.id,
      branch_id: employee.branch_id,
      check_in_id: dto.check_in_id ?? null,
      work_date: dto.work_date,
      requested_direction: dto.requested_direction,
      requested_time: requested,
      reason: dto.reason.trim(),
      created_by: userId,
    });

    await this.notifications.notifySafe({
      type: 'correction.pending',
      params: {
        employee_name: employee.full_name,
        work_date: dto.work_date,
        direction: dto.requested_direction,
      },
      entity: { kind: 'correction_request', id, label: dto.work_date },
      branchId: employee.branch_id,
      actorUserId: userId,
      recipients: {
        permissions: [
          { code: 'att.correction.approve', branchId: employee.branch_id },
        ],
      },
      groupKey: `correction.pending:${employee.branch_id}`,
      dedupeKey: `correction.pending:${id}`,
    });

    return this.getCorrectionView(id);
  }

  async myCorrections(
    userId: string,
    query: ListApprovalsQueryDto,
  ): Promise<Paged<CorrectionRequestView>> {
    const employee = await this.punchesService.getMyEmployee(userId);

    return this.listCorrections({ ...query, employee_id: employee.id }, null);
  }

  getCorrections(
    query: ListApprovalsQueryDto,
    scope: DataScope,
  ): Promise<Paged<CorrectionRequestView>> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    return this.listCorrections(query, scope);
  }

  async approveCorrection(
    id: string,
    userId: string,
    scope: DataScope,
  ): Promise<CorrectionRequestView> {
    const approverEmployeeId =
      await this.repository.findEmployeeIdByUser(userId);

    await this.repository.knex.transaction(async (trx) => {
      const request = await this.repository.findCorrection(id, trx);

      if (!request) throw this.correctionNotFound();

      assertBranchInScope(scope, request.branch_id);
      this.assertPending(request.status);
      this.assertNotOwn(approverEmployeeId, request.employee_id);
      await this.summaryService.assertOpen(trx, request.employee_id, [
        request.work_date,
      ]);

      await this.repository.lockEmployee(trx, request.employee_id);

      if (request.check_in_id) {
        await this.repository.voidCheckIn(trx, request.check_in_id, request.id);
      }

      const assignment = await this.repository.findDayAssignment(
        request.employee_id,
        request.work_date,
        trx,
      );

      const created = await this.repository.insertCheckIn(trx, {
        employee_id: request.employee_id,
        branch_id: request.branch_id,
        work_date: request.work_date,
        shift_assignment_id: assignment?.id ?? null,
        direction: request.requested_direction,
        method: 'correction',
        occurred_at: request.requested_time,
        verified_by: 'correction',
        correction_request_id: request.id,
        created_by: userId,
      });

      await this.repository.updateCorrection(trx, id, {
        status: 'approved',
        approver_id: userId,
        decided_at: new Date(),
        created_check_in_id: created.id,
      });

      await this.notifyCorrection(trx, request, userId, 'approved', null);

      await this.summaryService.computeDay(
        trx,
        request.employee_id,
        request.work_date,
      );
    });

    return this.getCorrectionView(id);
  }

  async rejectCorrection(
    id: string,
    reason: string,
    userId: string,
    scope: DataScope,
  ): Promise<CorrectionRequestView> {
    const approverEmployeeId =
      await this.repository.findEmployeeIdByUser(userId);

    await this.repository.knex.transaction(async (trx) => {
      const request = await this.repository.findCorrection(id, trx);

      if (!request) throw this.correctionNotFound();

      assertBranchInScope(scope, request.branch_id);
      this.assertPending(request.status);
      this.assertNotOwn(approverEmployeeId, request.employee_id);

      await this.repository.updateCorrection(trx, id, {
        status: 'rejected',
        approver_id: userId,
        decided_at: new Date(),
        rejection_reason: reason.trim(),
      });

      await this.notifyCorrection(trx, request, userId, 'rejected', reason);
    });

    return this.getCorrectionView(id);
  }

  /* ------------------------------ overtime ------------------------ */

  async getOvertime(
    query: ListApprovalsQueryDto,
    scope: DataScope,
  ): Promise<Paged<OvertimeRecordView>> {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { items, total } = await this.repository.listOvertime(
      { ...query, limit, offset: (page - 1) * limit },
      scope,
    );

    return { items, total, page, limit };
  }

  async decideOvertime(
    id: string,
    decision: 'approved' | 'rejected',
    reason: string | null,
    userId: string,
    scope: DataScope,
  ): Promise<OvertimeRecordView> {
    const approverEmployeeId =
      await this.repository.findEmployeeIdByUser(userId);

    await this.repository.knex.transaction(async (trx) => {
      const record = await this.repository.findOvertime(id, trx);

      if (!record) {
        throw new NotFoundException({
          code: 'OVERTIME_NOT_FOUND',
          message: 'Overtime record was not found.',
        });
      }

      assertBranchInScope(scope, record.branch_id);
      this.assertPending(record.status);
      this.assertNotOwn(approverEmployeeId, record.employee_id);
      await this.summaryService.assertOpen(trx, record.employee_id, [
        record.work_date,
      ]);

      await this.repository.updateOvertime(trx, id, {
        status: decision,
        approver_id: userId,
        decided_at: new Date(),
        rejection_reason: reason,
        updated_at: new Date(),
      });

      await this.notifications.resolve(trx, { kind: 'overtime_record', id });
    });

    const view = await this.repository.findOvertimeView(id);

    return view as OvertimeRecordView;
  }

  /* ------------------------------ helpers ------------------------- */

  private async notifyCorrection(
    trx: Knex.Transaction,
    request: CorrectionRequest,
    actorUserId: string,
    outcome: 'approved' | 'rejected',
    reason: string | null,
  ): Promise<void> {
    const entity = {
      kind: 'correction_request',
      id: request.id,
      label: request.work_date,
    };

    await this.notifications.resolve(trx, entity);

    const employee = await this.notifications.employeeInfo(
      trx,
      request.employee_id,
    );

    await this.notifications.notify(trx, {
      type:
        outcome === 'approved' ? 'correction.approved' : 'correction.rejected',
      params: {
        work_date: request.work_date,
        direction: request.requested_direction,
        reason: reason?.trim() || null,
      },
      entity,
      branchId: request.branch_id,
      actorUserId,
      recipients: { userIds: [employee?.user_id] },
      dedupeKey: `correction.${outcome}:${request.id}`,
    });
  }

  private async listCorrections(
    query: ListApprovalsQueryDto,
    scope: DataScope | null,
  ): Promise<Paged<CorrectionRequestView>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { items, total } = await this.repository.listCorrections(
      { ...query, limit, offset: (page - 1) * limit },
      scope,
    );

    return { items, total, page, limit };
  }

  private async getCorrectionView(id: string): Promise<CorrectionRequestView> {
    const view = await this.repository.findCorrectionView(id);

    if (!view) throw this.correctionNotFound();

    return view;
  }

  private assertPending(status: string): void {
    if (status !== 'pending_approval') {
      throw new ConflictException({
        code: 'ALREADY_DECIDED',
        message: `This request is already ${status}.`,
        status,
      });
    }
  }

  /*
   * Nobody approves their own attendance.
   */
  private assertNotOwn(
    approverEmployeeId: string | null,
    employeeId: string,
  ): void {
    if (approverEmployeeId && approverEmployeeId === employeeId) {
      throw new ForbiddenException({
        code: 'CANNOT_APPROVE_OWN_REQUEST',
        message: 'You cannot decide on your own attendance.',
      });
    }
  }

  private correctionNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'CORRECTION_NOT_FOUND',
      message: 'Correction request was not found.',
    });
  }
}
