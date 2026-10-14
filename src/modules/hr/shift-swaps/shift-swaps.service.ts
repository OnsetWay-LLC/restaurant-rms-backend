import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import type { AuthorizationAssignment } from '../../../auth/authorization/authorization.types';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';

import { NotificationsService } from '../../notifications/notifications.service';

import { CreateShiftSwapDto } from './dto/create-shift-swap.dto';
import { ListShiftSwapsQueryDto } from './dto/list-shift-swaps-query.dto';

import { ShiftSwapsRepository } from './shift-swaps.repository';
import type {
  SwapCandidate,
  ShiftSwapRequest,
  ShiftSwapView,
  SwapAssignmentRow,
  SwapStatus,
} from './shift-swaps.types';

export interface SwapActor {
  userId: string;
  assignments: AuthorizationAssignment[];
}

const EXPIRY_HOURS = 48;

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  );
}

/*
 * FR-HRM-007 / BR-HRM-08 — shift swaps.
 * pending_target_approval ─(colleague)→ pending_manager_approval
 *   ─(branch manager)→ approved: the shift(s) move in ATT.
 * Without target_assignment_id the colleague covers the shift; with it
 * the two shifts are exchanged.
 */
@Injectable()
export class ShiftSwapsService {
  constructor(
    private readonly repository: ShiftSwapsRepository,
    private readonly notifications: NotificationsService,
  ) {}

  async create(
    dto: CreateShiftSwapDto,
    actor: SwapActor,
  ): Promise<ShiftSwapView> {
    const ownId = await this.requireOwnEmployee(actor.userId);

    if (dto.target_employee_id === ownId) {
      throw new UnprocessableEntityException({
        code: 'TARGET_IS_REQUESTER',
        message: 'Choose a colleague, not yourself.',
      });
    }

    const id = await this.repository.knex
      .transaction(async (trx) => {
        const mine = await this.loadAssignment(trx, dto.shift_assignment_id);

        if (mine.employee_id !== ownId) {
          throw new ForbiddenException({
            code: 'NOT_YOUR_SHIFT',
            message: 'You can only swap your own shift.',
          });
        }

        const target = await this.repository.findEmployee(
          dto.target_employee_id,
        );

        if (!target || target.employment_status === 'terminated') {
          throw new UnprocessableEntityException({
            code: 'TARGET_NOT_ACTIVE',
            message: 'The colleague was not found or is not active.',
          });
        }

        if (target.branch_id !== mine.branch_id) {
          throw new UnprocessableEntityException({
            code: 'TARGET_OTHER_BRANCH',
            message: 'The colleague must work in the same branch as the shift.',
          });
        }

        let theirs: SwapAssignmentRow | null = null;

        if (dto.target_shift_assignment_id) {
          theirs = await this.loadAssignment(
            trx,
            dto.target_shift_assignment_id,
          );

          if (theirs.employee_id !== target.id) {
            throw new UnprocessableEntityException({
              code: 'TARGET_SHIFT_MISMATCH',
              message: 'The exchanged shift does not belong to the colleague.',
            });
          }
        }

        await this.validateSwap(trx, mine, target.id, theirs);

        const newId = await this.repository.insertRequest(trx, {
          branch_id: mine.branch_id,
          requester_employee_id: ownId,
          requester_assignment_id: mine.id,
          target_employee_id: target.id,
          target_assignment_id: theirs?.id ?? null,
          reason: dto.reason?.trim() || null,
          expires_at: new Date(Date.now() + EXPIRY_HOURS * 3600000),
          created_by: actor.userId,
        });

        await this.notifySwap(
          trx,
          {
            id: newId,
            branch_id: mine.branch_id,
            requester_employee_id: ownId,
            requester_assignment_id: mine.id,
            target_employee_id: target.id,
            target_assignment_id: theirs?.id ?? null,
          },
          'swap.requested_to_me',
          { target: true },
          actor.userId,
        );

        return newId;
      })
      .catch((error: unknown) => {
        if (isUniqueViolation(error)) {
          throw new ConflictException({
            code: 'SWAP_ALREADY_REQUESTED',
            message: 'There is already an open swap request for this shift.',
          });
        }
        throw error;
      });

    return this.getView(id);
  }

  /*
   * Colleagues an employee can ask to take / exchange one of his own
   * future shifts (same branch, working). A normal employee has no
   * hr.employee.view, so the picker reads this instead.
   */
  async candidates(
    shiftAssignmentId: string,
    userId: string,
  ): Promise<{ shift_assignment_id: string; candidates: SwapCandidate[] }> {
    const ownId = await this.requireOwnEmployee(userId);
    const mine = await this.repository.findAssignment(
      this.repository.knex,
      shiftAssignmentId,
    );

    if (!mine) {
      throw new NotFoundException({
        code: 'SHIFT_ASSIGNMENT_NOT_FOUND',
        message: 'Shift assignment was not found.',
      });
    }

    if (mine.employee_id !== ownId) {
      throw new ForbiddenException({
        code: 'NOT_YOUR_SHIFT',
        message: 'You can only swap your own shift.',
      });
    }

    const colleagues = await this.repository.listColleagues(
      mine.branch_id,
      ownId,
    );
    const ids = colleagues.map((colleague) => colleague.id);
    const busy = await this.repository.busyEmployees(
      ids,
      new Date(mine.planned_start_at),
      new Date(mine.planned_end_at),
    );
    const shifts = await this.repository.listFutureShifts(
      ids,
      new Date(Date.now() + 14 * 24 * 3600000),
    );

    return {
      shift_assignment_id: mine.id,
      candidates: colleagues.map((colleague) => ({
        employee_id: colleague.id,
        full_name: colleague.full_name,
        employee_code: colleague.employee_code,
        position_title: colleague.position_title,
        busy_at_my_shift: busy.has(colleague.id),
        shifts: shifts
          .filter((shift) => shift.employee_id === colleague.id)
          .map((shift) => ({
            id: shift.id,
            work_date: shift.work_date,
            planned_start_at: shift.planned_start_at,
            planned_end_at: shift.planned_end_at,
            shift_name: shift.shift_name,
          })),
      })),
    };
  }

  async list(
    query: ListShiftSwapsQueryDto,
    scope: DataScope | null,
    employeeId?: string,
  ): Promise<{
    items: ShiftSwapView[];
    total: number;
    page: number;
    limit: number;
  }> {
    if (query.branch_id && scope) assertBranchInScope(scope, query.branch_id);

    await this.repository.expireDue();

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { items, total } = await this.repository.list(
      {
        branch_id: query.branch_id,
        status: query.status,
        employee_id: employeeId,
        limit,
        offset: (page - 1) * limit,
      },
      scope,
    );

    return { items, total, page, limit };
  }

  async listMine(
    userId: string,
    query: ListShiftSwapsQueryDto,
  ): Promise<{
    items: ShiftSwapView[];
    total: number;
    page: number;
    limit: number;
  }> {
    const ownId = await this.requireOwnEmployee(userId);

    return this.list(query, null, ownId);
  }

  /*
   * The colleague accepts (only the target employee).
   */
  async approvePeer(id: string, actor: SwapActor): Promise<ShiftSwapView> {
    const ownId = await this.requireOwnEmployee(actor.userId);

    await this.repository.expireDue();
    await this.repository.knex.transaction(async (trx) => {
      const request = await this.lock(trx, id);

      if (request.target_employee_id !== ownId) {
        throw new ForbiddenException({
          code: 'NOT_THE_TARGET',
          message: 'Only the asked colleague can accept this swap.',
        });
      }

      this.assertStatus(request, ['pending_target_approval']);

      await this.repository.updateRequest(trx, id, {
        status: 'pending_manager_approval',
        target_decided_at: new Date(),
      });

      await this.notifications.resolve(trx, { kind: 'shift_swap', id });
      await this.notifySwap(
        trx,
        request,
        'swap.peer_accepted',
        { requester: true },
        actor.userId,
      );
      await this.notifySwap(
        trx,
        request,
        'swap.pending_manager',
        { approvers: true },
        actor.userId,
      );
    });

    return this.getView(id);
  }

  /*
   * Branch manager approval: re-validates and moves the shift(s).
   */
  async approveManager(
    id: string,
    actor: SwapActor,
    scope: DataScope,
  ): Promise<ShiftSwapView> {
    const ownId = await this.repository.findEmployeeIdByUser(actor.userId);

    await this.repository.expireDue();
    await this.repository.knex.transaction(async (trx) => {
      const request = await this.lock(trx, id);

      assertBranchInScope(scope, request.branch_id);
      this.assertStatus(request, ['pending_manager_approval']);

      if (
        ownId &&
        (ownId === request.requester_employee_id ||
          ownId === request.target_employee_id)
      ) {
        throw new ForbiddenException({
          code: 'CANNOT_APPROVE_OWN_REQUEST',
          message:
            'You are part of this swap; another manager must approve it.',
        });
      }

      const mine = await this.loadAssignment(
        trx,
        request.requester_assignment_id,
      );
      const theirs = request.target_assignment_id
        ? await this.loadAssignment(trx, request.target_assignment_id)
        : null;

      if (
        mine.employee_id !== request.requester_employee_id ||
        (theirs && theirs.employee_id !== request.target_employee_id)
      ) {
        throw new ConflictException({
          code: 'SHIFT_CHANGED',
          message: 'The shifts changed since the request; ask for a new swap.',
        });
      }

      await this.validateSwap(trx, mine, request.target_employee_id, theirs);

      await this.repository.moveAssignment(
        trx,
        mine.id,
        request.target_employee_id,
      );
      if (theirs)
        await this.repository.moveAssignment(
          trx,
          theirs.id,
          request.requester_employee_id,
        );

      await this.repository.updateRequest(trx, id, {
        status: 'approved',
        manager_decided_by: actor.userId,
        manager_decided_at: new Date(),
      });

      await this.notifications.resolve(trx, { kind: 'shift_swap', id });
      await this.notifySwap(
        trx,
        request,
        'swap.approved',
        { requester: true, target: true },
        actor.userId,
      );
    });

    return this.getView(id);
  }

  /*
   * The colleague (first step) or the branch manager (second step).
   */
  async reject(
    id: string,
    reason: string,
    actor: SwapActor,
    scope: DataScope,
  ): Promise<ShiftSwapView> {
    const ownId = await this.repository.findEmployeeIdByUser(actor.userId);

    await this.repository.expireDue();
    await this.repository.knex.transaction(async (trx) => {
      const request = await this.lock(trx, id);

      this.assertStatus(request, [
        'pending_target_approval',
        'pending_manager_approval',
      ]);

      const allowed =
        request.status === 'pending_target_approval'
          ? request.target_employee_id === ownId
          : hasPermissionForBranch(
              actor.assignments,
              'hr.shift_swap.approve',
              request.branch_id,
            );

      if (!allowed) {
        throw new ForbiddenException({
          code: 'NOT_CURRENT_APPROVER',
          message:
            'Only the colleague (first) or the branch manager (then) can reject.',
        });
      }

      if (request.status === 'pending_manager_approval')
        assertBranchInScope(scope, request.branch_id);

      await this.repository.updateRequest(trx, id, {
        status: 'rejected',
        rejection_reason: reason.trim(),
        rejected_by: actor.userId,
      });

      await this.notifications.resolve(trx, { kind: 'shift_swap', id });

      if (request.status === 'pending_target_approval') {
        await this.notifySwap(
          trx,
          request,
          'swap.peer_rejected',
          { requester: true },
          actor.userId,
          reason,
        );
      } else {
        await this.notifySwap(
          trx,
          request,
          'swap.rejected',
          { requester: true, target: true },
          actor.userId,
          reason,
        );
      }
    });

    return this.getView(id);
  }

  async cancel(id: string, actor: SwapActor): Promise<ShiftSwapView> {
    const ownId = await this.requireOwnEmployee(actor.userId);

    await this.repository.knex.transaction(async (trx) => {
      const request = await this.lock(trx, id);

      if (request.requester_employee_id !== ownId) {
        throw new ForbiddenException({
          code: 'NOT_YOUR_REQUEST',
          message: 'Only the requester can cancel the swap.',
        });
      }

      this.assertStatus(request, [
        'pending_target_approval',
        'pending_manager_approval',
      ]);

      await this.repository.updateRequest(trx, id, { status: 'cancelled' });

      await this.notifications.resolve(trx, { kind: 'shift_swap', id });
      await this.notifySwap(
        trx,
        request,
        'swap.cancelled',
        { target: true },
        actor.userId,
      );
    });

    return this.getView(id);
  }

  /* ------------------------------ helpers ------------------------- */

  /*
   * NTF: requester / colleague / branch approvers (hr.shift_swap.approve).
   */
  private async notifySwap(
    trx: Knex.Transaction,
    request: Pick<
      ShiftSwapRequest,
      | 'id'
      | 'branch_id'
      | 'requester_employee_id'
      | 'requester_assignment_id'
      | 'target_employee_id'
      | 'target_assignment_id'
    >,
    type: string,
    to: { requester?: boolean; target?: boolean; approvers?: boolean },
    actorUserId: string,
    reason?: string | null,
  ): Promise<void> {
    const requester = await this.notifications.employeeInfo(
      trx,
      request.requester_employee_id,
    );
    const target = await this.notifications.employeeInfo(
      trx,
      request.target_employee_id,
    );
    const shift = await this.repository.findAssignment(
      trx,
      request.requester_assignment_id,
    );

    await this.notifications.notify(trx, {
      type,
      params: {
        requester_name: requester?.name ?? null,
        target_name: target?.name ?? null,
        kind: request.target_assignment_id ? 'exchange' : 'cover',
        shift_date: shift?.work_date ?? null,
        reason: reason?.trim() || null,
      },
      entity: {
        kind: 'shift_swap',
        id: request.id,
        label: shift?.work_date ?? null,
      },
      branchId: request.branch_id,
      actorUserId,
      recipients: {
        userIds: [
          to.requester ? requester?.user_id : null,
          to.target ? target?.user_id : null,
        ],
        permissions: to.approvers
          ? [{ code: 'hr.shift_swap.approve', branchId: request.branch_id }]
          : [],
      },
      groupKey: to.approvers
        ? `swap.pending_manager:${request.branch_id}`
        : undefined,
      dedupeKey: `${type}:${request.id}`,
    });
  }

  /*
   * Future shifts only, no punches, months still open, and no time
   * conflict for either side (409 SHIFT_CONFLICT).
   */
  private async validateSwap(
    trx: Knex.Transaction,
    mine: SwapAssignmentRow,
    targetEmployeeId: string,
    theirs: SwapAssignmentRow | null,
  ): Promise<void> {
    const now = Date.now();
    const shifts = theirs ? [mine, theirs] : [mine];

    if (
      shifts.some((shift) => new Date(shift.planned_start_at).getTime() <= now)
    ) {
      throw new UnprocessableEntityException({
        code: 'SHIFT_ALREADY_STARTED',
        message: 'Only future shifts can be swapped.',
      });
    }

    if (
      theirs &&
      new Date(theirs.planned_start_at).getTime() ===
        new Date(mine.planned_start_at).getTime()
    ) {
      throw new UnprocessableEntityException({
        code: 'SAME_SHIFT_TIME',
        message:
          'Both shifts start at the same time; there is nothing to swap.',
      });
    }

    if (
      await this.repository.hasCheckIns(
        trx,
        shifts.map((shift) => shift.id),
      )
    ) {
      throw new ConflictException({
        code: 'SHIFT_HAS_PUNCHES',
        message: 'The shift already has attendance punches.',
      });
    }

    const closed =
      (await this.repository.isClosed(trx, mine.employee_id, mine.work_date)) ||
      (await this.repository.isClosed(trx, targetEmployeeId, mine.work_date)) ||
      (theirs !== null &&
        ((await this.repository.isClosed(
          trx,
          theirs.employee_id,
          theirs.work_date,
        )) ||
          (await this.repository.isClosed(
            trx,
            mine.employee_id,
            theirs.work_date,
          ))));

    if (closed) {
      throw new ConflictException({
        code: 'PERIOD_LOCKED',
        message: 'The attendance / payroll of this month is already closed.',
      });
    }

    const ignore = theirs ? [mine.id, theirs.id] : [mine.id];

    if (
      await this.repository.hasConflict(
        trx,
        targetEmployeeId,
        new Date(mine.planned_start_at),
        new Date(mine.planned_end_at),
        ignore,
      )
    ) {
      throw new ConflictException({
        code: 'SHIFT_CONFLICT',
        message: 'The colleague already has a shift at that time.',
      });
    }

    if (
      theirs &&
      (await this.repository.hasConflict(
        trx,
        mine.employee_id,
        new Date(theirs.planned_start_at),
        new Date(theirs.planned_end_at),
        ignore,
      ))
    ) {
      throw new ConflictException({
        code: 'SHIFT_CONFLICT',
        message:
          "You already have a shift at the time of the colleague's shift.",
      });
    }
  }

  private async loadAssignment(
    trx: Knex.Transaction,
    id: string,
  ): Promise<SwapAssignmentRow> {
    const assignment = await this.repository.findAssignment(trx, id);

    if (!assignment) {
      throw new NotFoundException({
        code: 'SHIFT_NOT_FOUND',
        message: 'Shift assignment was not found.',
      });
    }

    return assignment;
  }

  private async requireOwnEmployee(userId: string): Promise<string> {
    const ownId = await this.repository.findEmployeeIdByUser(userId);

    if (!ownId) {
      throw new ForbiddenException({
        code: 'NOT_LINKED_TO_EMPLOYEE',
        message: 'Your user is not linked to an employee file.',
      });
    }

    return ownId;
  }

  private async lock(
    trx: Knex.Transaction,
    id: string,
  ): Promise<ShiftSwapRequest> {
    const request = await this.repository.findRequest(trx, id);

    if (!request) {
      throw new NotFoundException({
        code: 'SHIFT_SWAP_NOT_FOUND',
        message: 'Shift swap request was not found.',
      });
    }

    return request;
  }

  private assertStatus(request: ShiftSwapRequest, allowed: SwapStatus[]): void {
    if (!allowed.includes(request.status)) {
      throw new ConflictException({
        code: 'INVALID_SWAP_STATUS',
        message: `Not allowed while the swap is ${request.status}.`,
        status: request.status,
        allowed_statuses: allowed,
      });
    }
  }

  private async getView(id: string): Promise<ShiftSwapView> {
    const view = await this.repository.findView(id);

    if (!view) {
      throw new NotFoundException({
        code: 'SHIFT_SWAP_NOT_FOUND',
        message: 'Shift swap request was not found.',
      });
    }

    return view;
  }
}
