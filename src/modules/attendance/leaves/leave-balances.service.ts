import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { AttendanceRepository } from '../attendance.repository';

import { AdjustEntitlementDto } from './dto/adjust-entitlement.dto';
import { AllocateEntitlementDto } from './dto/allocate-entitlement.dto';
import { BulkAllocateDto } from './dto/bulk-allocate.dto';
import { CreateLeaveTypeDto } from './dto/create-leave-type.dto';
import { LedgerQueryDto } from './dto/ledger-query.dto';
import { UpdateLeaveTypeDto } from './dto/update-leave-type.dto';

import { prorateEntitlement } from './leave-proration';
import { LeaveRolloverService } from './leave-rollover.service';
import { LeavesRepository } from './leaves.repository';
import type {
  LeaveBalance,
  LeaveEntitlement,
  LeaveType,
  LedgerLine,
  LedgerTransactionType,
} from './leaves.types';

function hasPostgresCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

/*
 * FR-ATT-017 / 018 / 021 — leave types, yearly balances, ledger.
 * The ledger is append-only and keeps the balance after each line.
 */
@Injectable()
export class LeaveBalancesService {
  constructor(
    private readonly leavesRepository: LeavesRepository,
    private readonly attendanceRepository: AttendanceRepository,
    private readonly rollover: LeaveRolloverService,
  ) {}

  /* ------------------------------ leave types --------------------- */

  getTypes(includeInactive: boolean): Promise<LeaveType[]> {
    return this.leavesRepository.listTypes(includeInactive);
  }

  async getType(id: string): Promise<LeaveType> {
    const type = await this.leavesRepository.findType(id);

    if (!type) {
      throw new NotFoundException({
        code: 'LEAVE_TYPE_NOT_FOUND',
        message: 'Leave type was not found.',
      });
    }

    return type;
  }

  async createType(
    dto: CreateLeaveTypeDto,
    actorUserId: string,
  ): Promise<LeaveType> {
    const code = dto.code
      ? dto.code.trim().toUpperCase()
      : `CUSTOM_${(await this.leavesRepository.countTypes()) + 1}`;

    if (await this.leavesRepository.findTypeByCode(code)) {
      throw this.duplicateCode();
    }

    try {
      const id = await this.leavesRepository.insertType({
        code,
        name: dto.name.trim(),
        is_paid: dto.is_paid ?? true,
        annual_days: dto.annual_days ?? 0,
        max_consecutive_days: dto.max_consecutive_days ?? null,
        allow_excess_as_deduction: dto.allow_excess_as_deduction ?? true,
        counts_weekly_off: dto.counts_weekly_off ?? false,
        sort_order: dto.sort_order ?? 100,
        created_by: actorUserId,
      });

      return this.getType(id);
    } catch (error) {
      if (hasPostgresCode(error, '23505')) throw this.duplicateCode();
      throw error;
    }
  }

  async updateType(
    id: string,
    dto: UpdateLeaveTypeDto,
    actorUserId: string,
  ): Promise<LeaveType> {
    await this.getType(id);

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

    if (dto.is_conversion_target === true) {
      const target = await this.leavesRepository.findConversionTarget();

      if (target && target.id !== id) {
        throw new UnprocessableEntityException({
          code: 'MULTIPLE_CONVERSION_TARGETS_NOT_ALLOWED',
          message: `"${target.name}" is already the conversion target. Unset it first.`,
        });
      }
    }

    data.updated_by = actorUserId;
    data.updated_at = new Date();

    try {
      await this.leavesRepository.updateType(id, data);
    } catch (error) {
      if (hasPostgresCode(error, '23505')) {
        throw new UnprocessableEntityException({
          code: 'MULTIPLE_CONVERSION_TARGETS_NOT_ALLOWED',
          message: 'Only one leave type can be the conversion target.',
        });
      }
      throw error;
    }

    return this.getType(id);
  }

  /* ------------------------------ entitlements -------------------- */

  async allocate(
    dto: AllocateEntitlementDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<LeaveEntitlement> {
    const type = await this.getActiveType(dto.leave_type_id);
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

    try {
      return await this.attendanceRepository.knex.transaction((trx) =>
        this.allocateOne(
          trx,
          employee.id,
          type,
          dto.year,
          dto.allocated_days ?? Number(type.annual_days),
          actorUserId,
          dto.allocated_days === undefined,
        ),
      );
    } catch (error) {
      if (hasPostgresCode(error, '23505')) {
        throw new ConflictException({
          code: 'ENTITLEMENT_ALREADY_ALLOCATED',
          message: 'This employee already has this balance for the year.',
        });
      }
      throw error;
    }
  }

  /*
   * HR gives the yearly days to every employee at once.
   */
  async bulkAllocate(
    dto: BulkAllocateDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<{ created: number; allocated_days: string }> {
    const type = await this.getActiveType(dto.leave_type_id);

    if (dto.branch_id) assertBranchInScope(scope, dto.branch_id);

    const days = dto.allocated_days ?? Number(type.annual_days);
    const employees =
      await this.leavesRepository.listEmployeesWithoutEntitlement(
        type.id,
        dto.year,
        dto.branch_id,
        scope,
      );

    await this.attendanceRepository.knex.transaction(async (trx) => {
      for (const employee of employees) {
        await this.allocateOne(
          trx,
          employee.id,
          type,
          dto.year,
          days,
          actorUserId,
          dto.allocated_days === undefined,
        );
      }
    });

    return {
      created: employees.length,
      allocated_days: new Decimal(days).toFixed(2),
    };
  }

  async adjust(
    id: string,
    dto: AdjustEntitlementDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<LeaveEntitlement> {
    const current = await this.leavesRepository.findEntitlementById(id);

    if (!current) {
      throw new NotFoundException({
        code: 'ENTITLEMENT_NOT_FOUND',
        message: 'Leave balance was not found.',
      });
    }

    const employee = await this.attendanceRepository.findEmployee(
      current.employee_id,
    );
    assertBranchInScope(scope, employee?.branch_id ?? null);

    await this.attendanceRepository.knex.transaction(async (trx) => {
      const row = await this.leavesRepository.findEntitlement(
        trx,
        current.employee_id,
        current.leave_type_id,
        current.year,
      );

      if (!row) return;

      const allocated = new Decimal(dto.allocated_days);
      const used = new Decimal(row.used_days);

      if (allocated.lessThan(used)) {
        throw new UnprocessableEntityException({
          code: 'BELOW_USED_DAYS',
          message: `The balance cannot be less than the used days (${used.toFixed(2)}).`,
        });
      }

      const delta = allocated.minus(row.allocated_days);

      if (delta.isZero()) return;

      await this.leavesRepository.updateEntitlement(trx, row.id, {
        allocated_days: allocated.toFixed(2),
        updated_by: actorUserId,
        updated_at: new Date(),
      });

      await this.writeLedger(trx, {
        employee_id: row.employee_id,
        leave_type_id: row.leave_type_id,
        year: row.year,
        transaction_type: 'manual_adjustment',
        amount_days: delta,
        balance_after: allocated.minus(used),
        reference_type: 'entitlement',
        reference_id: row.id,
        reason: dto.reason.trim(),
        created_by: actorUserId,
      });
    });

    return (await this.leavesRepository.findEntitlementById(
      id,
    )) as LeaveEntitlement;
  }

  async getBalances(
    employeeId: string,
    year: number | undefined,
    scope: DataScope | null,
  ): Promise<{
    employee_id: string;
    year: number;
    balances: LeaveBalance[];
  }> {
    const employee = await this.attendanceRepository.findEmployee(employeeId);

    if (!employee) {
      throw new NotFoundException({
        code: 'EMPLOYEE_NOT_FOUND',
        message: 'Employee was not found.',
      });
    }

    if (scope) assertBranchInScope(scope, employee.branch_id);

    const targetYear = year ?? new Date().getFullYear();

    return {
      employee_id: employeeId,
      year: targetYear,
      balances: await this.leavesRepository.listBalances(
        employeeId,
        targetYear,
      ),
    };
  }

  async getLedger(
    query: LedgerQueryDto,
    scope: DataScope | null,
  ): Promise<{
    items: LedgerLine[];
    total: number;
    page: number;
    limit: number;
  }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { items, total } = await this.leavesRepository.listLedger(
      {
        employee_id: query.employee_id,
        leave_type_id: query.leave_type_id,
        year: query.year,
        limit,
        offset: (page - 1) * limit,
      },
      scope,
    );

    return { items, total, page, limit };
  }

  /* ------------------------------ ledger operations --------------- */

  /*
   * Takes up to "days" from the balance; returns what it covered.
   */
  async consume(
    trx: Knex.Transaction,
    input: {
      employeeId: string;
      leaveTypeId: string;
      year: number;
      days: Decimal;
      type: 'consumption' | 'conversion_consumption' | 'absence_consumption';
      referenceType: string;
      referenceId: string;
      actorUserId: string;
      reason?: string;
      perDay?: boolean;
    },
  ): Promise<Decimal> {
    const row = await this.leavesRepository.findEntitlement(
      trx,
      input.employeeId,
      input.leaveTypeId,
      input.year,
    );

    if (!row) return new Decimal(0);

    const available = new Decimal(row.allocated_days).minus(row.used_days);
    let covered = Decimal.max(0, Decimal.min(available, input.days));

    if (input.perDay) covered = covered.floor();

    if (covered.isZero()) return covered;

    const used = new Decimal(row.used_days).plus(covered);

    await this.leavesRepository.updateEntitlement(trx, row.id, {
      used_days: used.toFixed(2),
      updated_at: new Date(),
    });

    /*
     * FR-ATT-014 — a conversion writes one line per day.
     */
    const parts = input.perDay
      ? Array.from({ length: covered.toNumber() }, () => new Decimal(1))
      : [covered];
    let balance = available;

    for (const part of parts) {
      balance = balance.minus(part);

      await this.writeLedger(trx, {
        employee_id: input.employeeId,
        leave_type_id: input.leaveTypeId,
        year: input.year,
        transaction_type: input.type,
        amount_days: part.negated(),
        balance_after: balance,
        reference_type: input.referenceType,
        reference_id: input.referenceId,
        reason: input.reason ?? null,
        created_by: input.actorUserId,
      });
    }

    return covered;
  }

  /*
   * Gives days back (cancelled approved leave).
   */
  async restore(
    trx: Knex.Transaction,
    input: {
      employeeId: string;
      leaveTypeId: string;
      year: number;
      days: Decimal;
      referenceType: string;
      referenceId: string;
      actorUserId: string;
      reason?: string;
    },
  ): Promise<void> {
    if (input.days.isZero()) return;

    const row = await this.leavesRepository.findEntitlement(
      trx,
      input.employeeId,
      input.leaveTypeId,
      input.year,
    );

    if (!row) return;

    const used = Decimal.max(0, new Decimal(row.used_days).minus(input.days));

    await this.leavesRepository.updateEntitlement(trx, row.id, {
      used_days: used.toFixed(2),
      updated_at: new Date(),
    });

    await this.writeLedger(trx, {
      employee_id: input.employeeId,
      leave_type_id: input.leaveTypeId,
      year: input.year,
      transaction_type: 'reversal',
      amount_days: input.days,
      balance_after: new Decimal(row.allocated_days).minus(used),
      reference_type: input.referenceType,
      reference_id: input.referenceId,
      reason: input.reason ?? 'Leave cancelled',
      created_by: input.actorUserId,
    });
  }

  /*
   * A line that does not change the balance (salary deduction info).
   */
  async noteDeduction(
    trx: Knex.Transaction,
    input: {
      employeeId: string;
      leaveTypeId: string;
      year: number;
      days: Decimal;
      type:
        | 'excess_to_salary_deduction'
        | 'unpaid_to_salary_deduction'
        | 'conversion_to_salary_deduction'
        | 'absence_to_salary_deduction';
      referenceType: string;
      referenceId: string;
      actorUserId: string;
    },
  ): Promise<void> {
    const row = await this.leavesRepository.findEntitlement(
      trx,
      input.employeeId,
      input.leaveTypeId,
      input.year,
    );
    const balance = row
      ? new Decimal(row.allocated_days).minus(row.used_days)
      : new Decimal(0);

    await this.writeLedger(trx, {
      employee_id: input.employeeId,
      leave_type_id: input.leaveTypeId,
      year: input.year,
      transaction_type: input.type,
      amount_days: input.days,
      balance_after: balance,
      reference_type: input.referenceType,
      reference_id: input.referenceId,
      reason: null,
      created_by: input.actorUserId,
    });
  }

  async availableDays(
    employeeId: string,
    leaveTypeId: string,
    year: number,
  ): Promise<Decimal> {
    const row = await this.leavesRepository.findEntitlement(
      this.attendanceRepository.knex,
      employeeId,
      leaveTypeId,
      year,
    );

    return row
      ? new Decimal(row.allocated_days).minus(row.used_days)
      : new Decimal(0);
  }

  async getActiveType(id: string): Promise<LeaveType> {
    const type = await this.getType(id);

    if (!type.is_active) {
      throw new UnprocessableEntityException({
        code: 'LEAVE_TYPE_INACTIVE',
        message: 'This leave type is inactive.',
      });
    }

    return type;
  }

  /* ------------------------------ helpers ------------------------- */

  private async allocateOne(
    trx: Knex.Transaction,
    employeeId: string,
    type: LeaveType,
    year: number,
    days: number,
    actorUserId: string,
    prorate = false,
  ): Promise<LeaveEntitlement> {
    let allocated = new Decimal(days);
    let reason: string | null = null;

    /*
     * FR-ATT-018 / BR-ATT-28 — the default (type) days of an employee hired
     * during the year are pro-rated; an explicit allocated_days is kept.
     */
    if (prorate) {
      const hire = await trx('hr_employees')
        .withSchema('app')
        .where({ id: employeeId })
        .select<{ hire_date: string | null }[]>('hire_date')
        .first();
      const prorated = prorateEntitlement(
        allocated,
        hire?.hire_date ?? null,
        year,
      );

      if (!prorated.eq(allocated)) {
        reason = `Pro-rata for hire date ${hire?.hire_date ?? ''}`;
        allocated = prorated;
      }
    }

    const row = await this.leavesRepository.insertEntitlement(trx, {
      employee_id: employeeId,
      leave_type_id: type.id,
      year,
      allocated_days: allocated.toFixed(2),
      created_by: actorUserId,
    });

    await this.writeLedger(trx, {
      employee_id: employeeId,
      leave_type_id: type.id,
      year,
      transaction_type: 'allocation',
      amount_days: allocated,
      balance_after: allocated,
      reference_type: 'entitlement',
      reference_id: row.id,
      reason,
      created_by: actorUserId,
    });

    /* FR-ATT-022: days left from last year are added (carry-over policy) */
    await this.rollover.carryIntoEntitlement(trx, row, type, actorUserId);

    return (
      (await this.leavesRepository.findEntitlement(
        trx,
        employeeId,
        type.id,
        year,
      )) ?? row
    );
  }

  private async writeLedger(
    trx: Knex.Transaction,
    line: {
      employee_id: string;
      leave_type_id: string;
      year: number;
      transaction_type: LedgerTransactionType;
      amount_days: Decimal;
      balance_after: Decimal;
      reference_type: string | null;
      reference_id: string | null;
      reason: string | null;
      created_by: string;
    },
  ): Promise<void> {
    await this.leavesRepository.insertLedger(trx, {
      ...line,
      amount_days: line.amount_days.toFixed(2),
      balance_after: line.balance_after.toFixed(2),
    });
  }

  private duplicateCode(): ConflictException {
    return new ConflictException({
      code: 'LEAVE_TYPE_CODE_DUPLICATE',
      message: 'A leave type with this code already exists.',
    });
  }
}
