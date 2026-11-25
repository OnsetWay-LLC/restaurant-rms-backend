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
import type { AuthorizationAssignment } from '../../../auth/authorization/authorization.types';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import { assertDifferentApprover } from '../../attendance/approval-sod';

import { NotificationsService } from '../../notifications/notifications.service';

import { CreateAdvanceDto } from './dto/create-advance.dto';
import { DisburseAdvanceDto } from './dto/disburse-advance.dto';
import { HrApproveAdvanceDto } from './dto/hr-approve-advance.dto';
import { ListAdvancesQueryDto } from './dto/list-advances-query.dto';
import { RecordRepaymentDto } from './dto/record-repayment.dto';

import { AdvancePolicyService } from './advance-policy.service';
import { buildPercentSchedule } from './advance-schedule';
import { AdvancesRepository } from './advances.repository';
import type {
  AdvanceDetail,
  AdvanceRequest,
  AdvanceRequestView,
  AdvanceStatus,
} from './advances.types';

export interface AdvanceActor {
  userId: string;
  assignments: AuthorizationAssignment[];
}

const ZERO = new Decimal(0);

function money(value: Decimal): string {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

function addMonths(monthStart: string, count: number): string {
  const d = new Date(`${monthStart}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + count);

  return d.toISOString().slice(0, 10);
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  );
}

/*
 * ADV — employee advances.
 * pending_manager ─(manager)→ pending_hr ─(HR + plan)→ approved
 *   ─(accountant disburses)→ disbursed ─(payroll / cash)→ settled
 * Journal entries (FR-ADV-016):
 *   disbursement:   Dr employee_advances / Cr cash or bank
 *   cash repayment: Dr cash or bank      / Cr employee_advances
 *   payroll:        part of the payroll entry (Cr employee_advances)
 */
@Injectable()
export class AdvancesService {
  constructor(
    private readonly advancesRepository: AdvancesRepository,
    private readonly postingService: PostingService,
    private readonly mappingsService: MappingsService,
    private readonly notifications: NotificationsService,
    private readonly policyService: AdvancePolicyService,
  ) {}

  /* ------------------------------ request ------------------------- */

  async create(
    dto: CreateAdvanceDto,
    actor: AdvanceActor,
    scope: DataScope,
  ): Promise<AdvanceRequestView> {
    const ownId = await this.advancesRepository.findEmployeeIdByUser(
      actor.userId,
    );
    const targetId = dto.employee_id ?? ownId;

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

    if (targetId !== ownId) {
      assertBranchInScope(scope, employee.branch_id);

      const canActForOthers =
        hasPermissionForBranch(
          actor.assignments,
          'hr.advance.manager_approve',
          employee.branch_id,
        ) ||
        hasPermissionForBranch(
          actor.assignments,
          'hr.advance.hr_approve',
          employee.branch_id,
        );

      if (!canActForOthers) {
        throw new ForbiddenException({
          code: 'NOT_ALLOWED_FOR_OTHERS',
          message: 'You can only request an advance for yourself.',
        });
      }
    }

    if (employee.employment_status === 'terminated') {
      throw new UnprocessableEntityException({
        code: 'EMPLOYEE_TERMINATED',
        message: 'The employee is terminated.',
      });
    }

    /*
     * FR-ADV-003 / BR-ADV-04 — automatic eligibility check. With no active
     * policy nothing is checked. A "block" policy refuses a not_eligible
     * request unless a holder of hr.advance.override_eligibility gives a
     * reason (stored on the request); a "warn" policy only records it.
     */
    const eligibility = await this.policyService.evaluate(
      this.advancesRepository.knex,
      employee.id,
      dto.amount,
    );
    let eligibilityStatus: string = eligibility.status;
    let overrideReason: string | null = null;

    if (eligibility.status === 'not_eligible') {
      const reason = dto.override_reason?.trim() || null;
      const canOverride = hasPermissionForBranch(
        actor.assignments,
        'hr.advance.override_eligibility',
        employee.branch_id,
      );

      if (reason && canOverride) {
        overrideReason = reason;
        eligibilityStatus = 'overridden';
      } else if (eligibility.enforcement === 'block') {
        if (reason) {
          throw new ForbiddenException({
            code: 'OVERRIDE_NOT_ALLOWED',
            message: 'You are not allowed to override the eligibility check.',
          });
        }

        throw new UnprocessableEntityException({
          code: 'ADVANCE_NOT_ELIGIBLE',
          message:
            'The employee is not eligible for this advance under the policy.',
          reasons: eligibility.reasons,
          max_allowed_amount: eligibility.max_allowed_amount,
        });
      }
    }

    try {
      const id = await this.advancesRepository.knex.transaction(async (trx) => {
        const newId = await this.advancesRepository.insertRequest(trx, {
          eligibility_status: eligibilityStatus,
          eligibility_reasons: JSON.stringify(eligibility.reasons),
          eligibility_override_reason: overrideReason,
          eligibility_override_by: overrideReason ? actor.userId : null,
          eligibility_override_at: overrideReason ? new Date() : null,
          request_number: await this.advancesRepository.nextRequestNumber(trx),
          employee_id: employee.id,
          branch_id: employee.branch_id,
          amount: new Decimal(dto.amount).toFixed(4),
          reason: dto.reason.trim(),
          needed_by: dto.needed_by ?? null,
          created_by: actor.userId,
        });
        const created = (await this.advancesRepository.findRequest(
          trx,
          newId,
        )) as AdvanceRequest;

        await this.notifyAdvance(trx, created, actor.userId, {
          type: 'advance.pending_manager',
          permission: 'hr.advance.manager_approve',
        });

        return newId;
      });

      return this.getView(id);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'ADVANCE_ALREADY_OPEN',
          message:
            'The employee already has an advance request under review or waiting for payment.',
        });
      }
      throw error;
    }
  }

  async list(
    query: ListAdvancesQueryDto,
    scope: DataScope | null,
    employeeId?: string,
  ): Promise<{
    items: AdvanceRequestView[];
    total: number;
    page: number;
    limit: number;
  }> {
    if (query.branch_id && scope) assertBranchInScope(scope, query.branch_id);

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { items, total } = await this.advancesRepository.listRequests(
      {
        branch_id: query.branch_id,
        employee_id: employeeId ?? query.employee_id,
        status: query.status,
        limit,
        offset: (page - 1) * limit,
      },
      scope,
    );

    return { items, total, page, limit };
  }

  async listMine(
    userId: string,
    query: ListAdvancesQueryDto,
  ): Promise<{
    items: AdvanceDetail[];
    total: number;
    page: number;
    limit: number;
  }> {
    const employeeId =
      await this.advancesRepository.findEmployeeIdByUser(userId);

    if (!employeeId) {
      throw new ForbiddenException({
        code: 'NOT_LINKED_TO_EMPLOYEE',
        message: 'Your user is not linked to an employee file.',
      });
    }

    const result = await this.list(query, null, employeeId);
    const items: AdvanceDetail[] = [];

    for (const item of result.items) items.push(await this.withSchedule(item));

    return { ...result, items };
  }

  async getDetail(id: string, scope: DataScope): Promise<AdvanceDetail> {
    const view = await this.getView(id);

    assertBranchInScope(scope, view.branch_id);

    return this.withSchedule(view);
  }

  /* ------------------------------ approvals ----------------------- */

  async managerApprove(
    id: string,
    note: string | undefined,
    actor: AdvanceActor,
    scope: DataScope,
  ): Promise<AdvanceDetail> {
    await this.advancesRepository.knex.transaction(async (trx) => {
      const request = await this.lock(trx, id, scope);

      this.assertStatus(request, ['pending_manager']);
      await this.assertNotOwn(actor, request);

      await this.advancesRepository.updateRequest(trx, id, {
        status: 'pending_hr',
        manager_decided_by: actor.userId,
        manager_decided_at: new Date(),
        manager_note: note?.trim() || null,
      });

      await this.notifyAdvance(trx, request, actor.userId, {
        type: 'advance.pending_hr',
        permission: 'hr.advance.hr_approve',
      });
    });

    return this.getDetail(id, scope);
  }

  /*
   * HR approves and sets the repayment plan; the expected schedule is
   * created now (FR-ADV-009) and deducted once the advance is paid.
   */
  async hrApprove(
    id: string,
    dto: HrApproveAdvanceDto,
    actor: AdvanceActor,
    scope: DataScope,
  ): Promise<AdvanceDetail> {
    const thisMonth = `${new Date().toISOString().slice(0, 7)}-01`;
    const firstDue = dto.first_due_month ? `${dto.first_due_month}-01` : null;

    if (firstDue && firstDue < thisMonth) {
      throw new UnprocessableEntityException({
        code: 'INVALID_FIRST_DUE_MONTH',
        message: 'The first installment month cannot be in the past.',
      });
    }

    await this.advancesRepository.knex.transaction(async (trx) => {
      const request = await this.lock(trx, id, scope);

      this.assertStatus(request, ['pending_hr']);
      await this.assertNotOwn(actor, request);
      /* G1: the HR stage is done by someone other than the manager stage */
      await assertDifferentApprover(
        trx,
        request.manager_decided_by,
        actor.userId,
      );

      /* BR-ADV-07 / FR-ADV-006 — plan limits of the policy */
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

      /* FR-ADV-006 — projected schedule (the payroll takes the real % each month) */
      const percentSchedule =
        dto.plan_type === 'percent_salary' && firstDue
          ? buildPercentSchedule(
              new Decimal(request.amount),
              new Decimal(dto.percent_of_salary ?? 0),
              new Decimal(
                await this.policyService.baseSalary(trx, request.employee_id),
              ),
              firstDue,
              1,
            )
          : null;

      if (dto.plan_type === 'percent_salary' && !percentSchedule) {
        throw new UnprocessableEntityException({
          code: 'PLAN_INVALID',
          message:
            'The percent is too low (more than 60 months) or the salary is zero.',
        });
      }

      const count =
        dto.plan_type === 'installments'
          ? (dto.installments_count ?? 1)
          : dto.plan_type === 'single_payment'
            ? 1
            : 0;

      await this.advancesRepository.updateRequest(trx, id, {
        status: 'approved',
        plan_type: dto.plan_type,
        installments_count: count || percentSchedule?.length || null,
        first_due_month: firstDue,
        percent_of_salary:
          dto.plan_type === 'percent_salary'
            ? new Decimal(dto.percent_of_salary ?? 0).toFixed(2)
            : null,
        percentage_base:
          dto.plan_type === 'percent_salary'
            ? (policy?.percentage_base ?? 'gross')
            : null,
        hr_decided_by: actor.userId,
        hr_decided_at: new Date(),
        hr_note: dto.note?.trim() || null,
      });

      await this.notifyAdvance(trx, request, actor.userId, {
        type: 'advance.approved',
        employee: true,
      });
      await this.notifyAdvance(trx, request, actor.userId, {
        type: 'advance.pending_disbursement',
        permission: 'hr.advance.disburse',
        resolve: false,
      });

      if (percentSchedule) {
        await this.advancesRepository.insertLines(
          trx,
          percentSchedule.map((item) => ({
            advance_id: id,
            employee_id: request.employee_id,
            ...item,
          })),
        );
      } else if (count > 0 && firstDue) {
        /*
         * FR-ADV-005 / BR-ADV-06 — equal installments, the rounding
         * remainder goes to the last one; the sum equals the amount.
         */
        const amount = new Decimal(request.amount);
        const installment = amount
          .dividedBy(count)
          .toDecimalPlaces(4, Decimal.ROUND_DOWN);
        const last = amount.minus(installment.times(count - 1));

        await this.advancesRepository.insertLines(
          trx,
          Array.from({ length: count }, (_, index) => ({
            advance_id: id,
            employee_id: request.employee_id,
            installment_number: index + 1,
            due_month: addMonths(firstDue, index),
            expected_amount: money(index === count - 1 ? last : installment),
          })),
        );
      }
    });

    return this.getDetail(id, scope);
  }

  /*
   * Rejection by the approver of the current step (with a reason).
   */
  async reject(
    id: string,
    reason: string,
    actor: AdvanceActor,
    scope: DataScope,
  ): Promise<AdvanceDetail> {
    await this.advancesRepository.knex.transaction(async (trx) => {
      const request = await this.lock(trx, id, scope);

      this.assertStatus(request, ['pending_manager', 'pending_hr']);

      const permission =
        request.status === 'pending_manager'
          ? 'hr.advance.manager_approve'
          : 'hr.advance.hr_approve';

      if (
        !hasPermissionForBranch(
          actor.assignments,
          permission,
          request.branch_id,
        )
      ) {
        throw new ForbiddenException({
          code: 'NOT_CURRENT_APPROVER',
          message: 'Only the approver of the current step can reject.',
        });
      }

      await this.assertNotOwn(actor, request);

      await this.advancesRepository.updateRequest(trx, id, {
        status: 'rejected',
        rejection_reason: reason.trim(),
        rejected_by: actor.userId,
      });

      await this.notifyAdvance(trx, request, actor.userId, {
        type: 'advance.rejected',
        employee: true,
        reason,
      });
    });

    return this.getDetail(id, scope);
  }

  /*
   * Before payment: the requester / employee while under review, HR
   * also after approval.
   */
  async cancel(
    id: string,
    actor: AdvanceActor,
    scope: DataScope,
  ): Promise<AdvanceDetail> {
    const ownId = await this.advancesRepository.findEmployeeIdByUser(
      actor.userId,
    );

    await this.advancesRepository.knex.transaction(async (trx) => {
      const request = await this.lock(trx, id, scope);

      this.assertStatus(request, ['pending_manager', 'pending_hr', 'approved']);

      const isOwner =
        request.created_by === actor.userId || request.employee_id === ownId;
      const isHr = hasPermissionForBranch(
        actor.assignments,
        'hr.advance.hr_approve',
        request.branch_id,
      );

      if (!(isHr || (isOwner && request.status !== 'approved'))) {
        throw new ForbiddenException({
          code: 'CANNOT_CANCEL',
          message: 'You cannot cancel this advance request.',
        });
      }

      await this.advancesRepository.updateRequest(trx, id, {
        status: 'cancelled',
        cancelled_by: actor.userId,
        cancelled_at: new Date(),
      });
      await this.advancesRepository.cancelOpenLines(trx, id);
      await this.notifications.resolve(trx, { kind: 'advance', id });
    });

    return this.getDetail(id, scope);
  }

  /* ------------------------------ money --------------------------- */

  /*
   * FR-ADV-012 / 016 — payment by the accountant.
   */
  async disburse(
    id: string,
    dto: DisburseAdvanceDto,
    actor: AdvanceActor,
    scope: DataScope,
  ): Promise<AdvanceDetail> {
    await this.advancesRepository.knex.transaction(async (trx) => {
      const request = await this.lock(trx, id, scope);

      this.assertStatus(request, ['approved']);
      await this.assertNotOwn(actor, request);

      const advancesAccount = await this.mappingsService.resolveAccountId(
        'employee_advances',
        request.branch_id,
        trx,
      );

      if (advancesAccount === dto.account_id) {
        throw new UnprocessableEntityException({
          code: 'INVALID_PAYMENT_ACCOUNT',
          message:
            'Choose the cash box or bank account the advance is paid from.',
        });
      }

      const entry = await this.postingService.postEntry(
        trx,
        {
          entry_date: new Date().toISOString().slice(0, 10),
          entry_type: 'advance',
          description: `Employee advance ${request.request_number}`,
          source_module: 'ADV',
          amounts_in: 'branch_currency',
          source_event_id: request.id,
          lines: [
            {
              account_id: advancesAccount,
              branch_id: request.branch_id,
              debit: request.amount,
              description: `Advance ${request.request_number}`,
            },
            {
              account_id: dto.account_id,
              branch_id: request.branch_id,
              credit: request.amount,
              description: `Advance ${request.request_number}`,
            },
          ],
        },
        actor.userId,
      );

      await this.advancesRepository.updateRequest(trx, id, {
        status: 'disbursed',
        remaining_balance: request.amount,
        disbursement_account_id: dto.account_id,
        disbursement_reference: dto.reference?.trim() || null,
        disbursement_journal_entry_id: entry.id,
        disbursed_by: actor.userId,
        disbursed_at: new Date(),
      });

      await this.notifyAdvance(trx, request, actor.userId, {
        type: 'advance.disbursed',
        employee: true,
      });
    });

    return this.getDetail(id, scope);
  }

  /*
   * FR-ADV-008 — cash repayment; idempotent with the Idempotency-Key
   * header (BR-ADV-10). Paid into the oldest open installments.
   */
  async recordRepayment(
    id: string,
    dto: RecordRepaymentDto,
    idempotencyKey: string | undefined,
    actor: AdvanceActor,
    scope: DataScope,
  ): Promise<AdvanceDetail> {
    const key = idempotencyKey?.trim() ? `cash:${idempotencyKey.trim()}` : null;

    if (key && (await this.advancesRepository.findTransactionByKey(key))) {
      return this.getDetail(id, scope);
    }

    await this.advancesRepository.knex.transaction(async (trx) => {
      const request = await this.lock(trx, id, scope);

      this.assertStatus(request, ['disbursed']);

      const amount = new Decimal(dto.amount);
      const remaining = new Decimal(request.remaining_balance);

      if (amount.greaterThan(remaining)) {
        throw new UnprocessableEntityException({
          code: 'AMOUNT_EXCEEDS_BALANCE',
          message: 'The amount is more than the remaining balance.',
          remaining_balance: request.remaining_balance,
        });
      }

      const advancesAccount = await this.mappingsService.resolveAccountId(
        'employee_advances',
        request.branch_id,
        trx,
      );

      if (advancesAccount === dto.account_id) {
        throw new UnprocessableEntityException({
          code: 'INVALID_PAYMENT_ACCOUNT',
          message:
            'Choose the cash box or bank account that received the money.',
        });
      }

      const transactionId = await this.advancesRepository.insertTransaction(
        trx,
        {
          advance_id: id,
          amount: money(amount),
          source: 'manual_cash',
          account_id: dto.account_id,
          reference: dto.reference?.trim() || null,
          idempotency_key: key,
          recorded_by: actor.userId,
        },
      );

      const entry = await this.postingService.postEntry(
        trx,
        {
          entry_date: new Date().toISOString().slice(0, 10),
          entry_type: 'advance',
          description: `Advance repayment ${request.request_number}`,
          source_module: 'ADV',
          amounts_in: 'branch_currency',
          source_event_id: transactionId,
          lines: [
            {
              account_id: dto.account_id,
              branch_id: request.branch_id,
              debit: money(amount),
              description: `Repayment ${request.request_number}`,
            },
            {
              account_id: advancesAccount,
              branch_id: request.branch_id,
              credit: money(amount),
              description: `Repayment ${request.request_number}`,
            },
          ],
        },
        actor.userId,
      );

      await this.advancesRepository.updateTransaction(trx, transactionId, {
        journal_entry_id: entry.id,
      });

      let left = amount;

      for (const line of await this.advancesRepository.listOpenLines(trx, id)) {
        if (left.lessThanOrEqualTo(0)) break;

        const outstanding = new Decimal(line.expected_amount).minus(
          line.paid_amount,
        );
        const take = Decimal.min(outstanding, left);
        const paid = new Decimal(line.paid_amount).plus(take);

        await this.advancesRepository.updateLine(trx, line.id, {
          paid_amount: money(paid),
          status: paid.greaterThanOrEqualTo(line.expected_amount)
            ? 'paid'
            : 'upcoming',
        });
        left = left.minus(take);
      }

      await this.reduceBalance(trx, request, amount);
    });

    return this.getDetail(id, scope);
  }

  /*
   * Used by the payroll and cash repayments.
   */
  async reduceBalance(
    trx: Knex.Transaction,
    request: AdvanceRequest,
    amount: Decimal,
  ): Promise<void> {
    const remaining = Decimal.max(
      ZERO,
      new Decimal(request.remaining_balance).minus(amount),
    );

    await this.advancesRepository.updateRequest(trx, request.id, {
      remaining_balance: money(remaining),
      ...(remaining.isZero()
        ? { status: 'settled', settled_at: new Date() }
        : {}),
    });

    if (remaining.isZero())
      await this.advancesRepository.cancelOpenLines(trx, request.id);
  }

  /* ------------------------------ helpers ------------------------- */

  /*
   * NTF: closes the open step of the advance (unless resolve = false),
   * then tells the next approvers or the employee.
   */
  private async notifyAdvance(
    trx: Knex.Transaction,
    request: AdvanceRequest,
    actorUserId: string,
    options: {
      type: string;
      permission?: string;
      employee?: boolean;
      reason?: string;
      resolve?: boolean;
    },
  ): Promise<void> {
    const entity = {
      kind: 'advance',
      id: request.id,
      label: request.request_number,
    };

    if (options.resolve !== false) {
      await this.notifications.resolve(trx, entity);
    }

    const employee = await this.notifications.employeeInfo(
      trx,
      request.employee_id,
    );

    await this.notifications.notify(trx, {
      type: options.type,
      params: {
        employee_name: employee?.name ?? null,
        request_number: request.request_number,
        amount: new Decimal(request.amount).toFixed(2),
        currency_code: await this.notifications.branchCurrency(
          trx,
          request.branch_id,
        ),
        reason: options.reason?.trim() || null,
      },
      entity,
      branchId: request.branch_id,
      actorUserId,
      recipients: {
        userIds: options.employee ? [employee?.user_id] : [],
        permissions: options.permission
          ? [{ code: options.permission, branchId: request.branch_id }]
          : [],
      },
      groupKey: options.permission
        ? `${options.type}:${request.branch_id}`
        : undefined,
      dedupeKey: `${options.type}:${request.id}`,
    });
  }

  private async getView(id: string): Promise<AdvanceRequestView> {
    const view = await this.advancesRepository.findView(id);

    if (!view) {
      throw new NotFoundException({
        code: 'ADVANCE_NOT_FOUND',
        message: 'Advance request was not found.',
      });
    }

    return view;
  }

  private async withSchedule(view: AdvanceRequestView): Promise<AdvanceDetail> {
    const db = this.advancesRepository.knex;

    return {
      ...view,
      lines: await this.advancesRepository.listLines(db, view.id),
      transactions: await this.advancesRepository.listTransactions(db, view.id),
    };
  }

  private async lock(
    trx: Knex.Transaction,
    id: string,
    scope: DataScope,
  ): Promise<AdvanceRequest> {
    const request = await this.advancesRepository.findRequest(trx, id);

    if (!request) {
      throw new NotFoundException({
        code: 'ADVANCE_NOT_FOUND',
        message: 'Advance request was not found.',
      });
    }

    assertBranchInScope(scope, request.branch_id);

    return request;
  }

  private assertStatus(
    request: AdvanceRequest,
    allowed: AdvanceStatus[],
  ): void {
    if (!allowed.includes(request.status)) {
      throw new ConflictException({
        code: 'INVALID_ADVANCE_STATUS',
        message: `Not allowed while the advance is ${request.status}.`,
        status: request.status,
        allowed_statuses: allowed,
      });
    }
  }

  private async assertNotOwn(
    actor: AdvanceActor,
    request: AdvanceRequest,
  ): Promise<void> {
    const ownId = await this.advancesRepository.findEmployeeIdByUser(
      actor.userId,
    );

    if (ownId && ownId === request.employee_id) {
      throw new ForbiddenException({
        code: 'CANNOT_APPROVE_OWN_REQUEST',
        message: 'You cannot act on your own advance.',
      });
    }
  }
}
