import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';

import type { UpsertAdvancePolicyDto } from './dto/advance-policy.dto';

const APP = 'app';

type Db = Knex | Knex.Transaction;

export interface AdvancePolicy {
  id: string;
  branch_id: string | null;
  is_active: boolean;
  max_amount_type: 'none' | 'fixed' | 'percent_of_salary';
  max_amount_value: string | null;
  min_service_months: number;
  max_concurrent: number;
  max_installments: number;
  max_percent_of_salary: string;
  percentage_base: 'gross' | 'net';
  min_net_salary: string;
  max_deferrals: number;
  enforcement: 'block' | 'warn';
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface EligibilityReason {
  code:
    | 'service_too_short'
    | 'max_amount_exceeded'
    | 'max_concurrent_exceeded'
    | 'net_salary_below_minimum';
  message: string;
  limit?: string;
  actual?: string;
  suggested_installments?: number;
}

export interface EligibilityResult {
  policy_id: string | null;
  enforcement: 'block' | 'warn' | null;
  status: 'eligible' | 'not_eligible' | 'not_checked';
  reasons: EligibilityReason[];
  max_allowed_amount: string | null;
}

interface EmployeeFacts {
  id: string;
  branch_id: string;
  hire_date: string;
  base_salary: string;
}

function monthsBetween(from: string, to: string): number {
  const fy = Number(from.slice(0, 4));
  const fm = Number(from.slice(5, 7));
  const fd = Number(from.slice(8, 10));
  const ty = Number(to.slice(0, 4));
  const tm = Number(to.slice(5, 7));
  const td = Number(to.slice(8, 10));

  return (ty - fy) * 12 + (tm - fm) - (td < fd ? 1 : 0);
}

/*
 * FR-ADV-001 / 003 — advance policy (default + per branch) and the
 * automatic eligibility check.
 *
 * No policy row (or an inactive one at the branch) = no checks, exactly the
 * behaviour before this feature. The branch policy wins over the default.
 * Policy changes affect new requests only (existing advances are untouched).
 */
@Injectable()
export class AdvancePolicyService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Db {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ policy -------------------------- */

  async list(scope: DataScope): Promise<AdvancePolicy[]> {
    const rows = await this.db()('adv_policies')
      .withSchema(APP)
      .select<AdvancePolicy[]>('*')
      .orderByRaw('branch_id IS NOT NULL, created_at');

    return rows.filter((row) => {
      try {
        assertBranchInScope(scope, row.branch_id);

        return true;
      } catch {
        return false;
      }
    });
  }

  async get(
    branchId: string | undefined,
    scope: DataScope,
  ): Promise<{
    policy: AdvancePolicy | null;
    effective: AdvancePolicy | null;
  }> {
    assertBranchInScope(scope, branchId ?? null);

    const own = await this.findOwn(this.db(), branchId ?? null);
    const effective = branchId
      ? await this.findEffective(this.db(), branchId)
      : own?.is_active
        ? own
        : null;

    return { policy: own ?? null, effective };
  }

  async upsert(
    dto: UpsertAdvancePolicyDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<{ policy: AdvancePolicy; existing_over_limit: number }> {
    assertBranchInScope(scope, dto.branch_id ?? null);

    if (dto.branch_id) {
      const branch = await this.db()('branches')
        .withSchema(APP)
        .where({ id: dto.branch_id })
        .select<{ id: string }[]>('id')
        .first();

      if (!branch) {
        throw new NotFoundException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Branch was not found.',
        });
      }
    }

    const current = await this.findOwn(this.db(), dto.branch_id ?? null);
    const maxType = dto.max_amount_type ?? current?.max_amount_type ?? 'none';
    const maxValue =
      dto.max_amount_value !== undefined
        ? new Decimal(dto.max_amount_value).toFixed(4)
        : (current?.max_amount_value ?? null);

    if (maxType !== 'none' && maxValue === null) {
      throw new UnprocessableEntityException({
        code: 'POLICY_MAX_AMOUNT_REQUIRED',
        message: 'max_amount_value is required for this max_amount_type.',
      });
    }

    const values: Record<string, unknown> = {
      max_amount_type: maxType,
      max_amount_value: maxType === 'none' ? null : maxValue,
    };

    if (dto.is_active !== undefined) values.is_active = dto.is_active;
    if (dto.min_service_months !== undefined)
      values.min_service_months = dto.min_service_months;
    if (dto.max_concurrent !== undefined)
      values.max_concurrent = dto.max_concurrent;
    if (dto.max_installments !== undefined)
      values.max_installments = dto.max_installments;
    if (dto.max_percent_of_salary !== undefined)
      values.max_percent_of_salary = new Decimal(
        dto.max_percent_of_salary,
      ).toFixed(2);
    if (dto.percentage_base !== undefined)
      values.percentage_base = dto.percentage_base;
    if (dto.min_net_salary !== undefined)
      values.min_net_salary = new Decimal(dto.min_net_salary).toFixed(4);
    if (dto.max_deferrals !== undefined)
      values.max_deferrals = dto.max_deferrals;
    if (dto.enforcement !== undefined) values.enforcement = dto.enforcement;

    let policy: AdvancePolicy;

    if (current) {
      const [row] = await this.db()('adv_policies')
        .withSchema(APP)
        .where({ id: current.id })
        .update({
          ...values,
          updated_by: actorUserId,
          updated_at: new Date(),
        })
        .returning<AdvancePolicy[]>('*');

      policy = row;
    } else {
      const [row] = await this.db()('adv_policies')
        .withSchema(APP)
        .insert({
          ...values,
          branch_id: dto.branch_id ?? null,
          created_by: actorUserId,
        })
        .returning<AdvancePolicy[]>('*');

      policy = row;
    }

    /* FR-ADV-001: lowering the cap never touches advances already paid */
    let existingOverLimit = 0;

    if (policy.max_amount_type === 'fixed' && policy.max_amount_value) {
      const counted = await this.db()('adv_advance_requests')
        .withSchema(APP)
        .whereIn('status', ['approved', 'disbursed'])
        .where('amount', '>', policy.max_amount_value)
        .modify((builder) => {
          if (policy.branch_id)
            void builder.where('branch_id', policy.branch_id);
        })
        .count<{ count: string }[]>('id as count');

      existingOverLimit = Number(counted[0]?.count ?? 0);
    }

    return { policy, existing_over_limit: existingOverLimit };
  }

  /* ----------------------------- lookups -------------------------- */

  /*
   * The policy that applies to a branch: its own (when active), else the
   * default (when active), else none. An inactive branch policy switches
   * the checks off for that branch.
   */
  async findEffective(db: Db, branchId: string): Promise<AdvancePolicy | null> {
    const own = await this.findOwn(db, branchId);

    if (own) return own.is_active ? own : null;

    const fallback = await this.findOwn(db, null);

    return fallback?.is_active ? fallback : null;
  }

  async baseSalary(db: Db, employeeId: string): Promise<string> {
    const row = await db('hr_employees')
      .withSchema(APP)
      .where({ id: employeeId })
      .select<{ base_salary: string }[]>('base_salary')
      .first();

    return row?.base_salary ?? '0';
  }

  /* --------------------------- eligibility ------------------------- */

  /*
   * FR-ADV-003 — service length, max amount, concurrent advances and the
   * net salary left after the smallest installment the policy allows.
   */
  async evaluate(
    db: Db,
    employeeId: string,
    amountValue: Decimal.Value,
  ): Promise<EligibilityResult> {
    const employee = await db('hr_employees')
      .withSchema(APP)
      .where({ id: employeeId })
      .select<EmployeeFacts[]>('id', 'branch_id', 'hire_date', 'base_salary')
      .first();

    if (!employee) {
      throw new NotFoundException({
        code: 'EMPLOYEE_NOT_FOUND',
        message: 'Employee was not found.',
      });
    }

    const policy = await this.findEffective(db, employee.branch_id);

    if (!policy) {
      return {
        policy_id: null,
        enforcement: null,
        status: 'not_checked',
        reasons: [],
        max_allowed_amount: null,
      };
    }

    const amount = new Decimal(amountValue);
    const salary = new Decimal(employee.base_salary);
    const reasons: EligibilityReason[] = [];

    const today = new Date().toISOString().slice(0, 10);
    const service = monthsBetween(employee.hire_date, today);

    if (service < policy.min_service_months) {
      reasons.push({
        code: 'service_too_short',
        message: 'The employee has not completed the minimum service period.',
        limit: String(policy.min_service_months),
        actual: String(service),
      });
    }

    let maxAllowed: Decimal | null = null;

    if (policy.max_amount_type === 'fixed' && policy.max_amount_value) {
      maxAllowed = new Decimal(policy.max_amount_value);
    } else if (
      policy.max_amount_type === 'percent_of_salary' &&
      policy.max_amount_value
    ) {
      maxAllowed = salary
        .times(policy.max_amount_value)
        .dividedBy(100)
        .toDecimalPlaces(4, Decimal.ROUND_DOWN);
    }

    if (maxAllowed && amount.greaterThan(maxAllowed)) {
      reasons.push({
        code: 'max_amount_exceeded',
        message: 'The amount is more than the maximum allowed advance.',
        limit: maxAllowed.toFixed(4),
        actual: amount.toFixed(4),
      });
    }

    const open = await db('adv_advance_requests')
      .withSchema(APP)
      .where({ employee_id: employee.id })
      .whereIn('status', [
        'pending_manager',
        'pending_hr',
        'approved',
        'disbursed',
      ])
      .count<{ count: string }[]>('id as count');
    const openCount = Number(open[0]?.count ?? 0);

    if (openCount >= policy.max_concurrent) {
      reasons.push({
        code: 'max_concurrent_exceeded',
        message: 'The employee has the maximum number of open advances.',
        limit: String(policy.max_concurrent),
        actual: String(openCount),
      });
    }

    const minNet = new Decimal(policy.min_net_salary);

    if (minNet.greaterThan(0)) {
      const smallest = amount
        .dividedBy(policy.max_installments)
        .toDecimalPlaces(4, Decimal.ROUND_UP);

      if (salary.minus(smallest).lessThan(minNet)) {
        const room = salary.minus(minNet);
        const suggested = room.greaterThan(0)
          ? amount.dividedBy(room).ceil().toNumber()
          : undefined;

        reasons.push({
          code: 'net_salary_below_minimum',
          message:
            'Even the longest plan leaves the net salary below the minimum.',
          limit: minNet.toFixed(4),
          actual: salary.minus(smallest).toFixed(4),
          suggested_installments: suggested,
        });
      }
    }

    return {
      policy_id: policy.id,
      enforcement: policy.enforcement,
      status: reasons.length === 0 ? 'eligible' : 'not_eligible',
      reasons,
      max_allowed_amount: maxAllowed ? maxAllowed.toFixed(4) : null,
    };
  }

  /* ----------------------------- helpers -------------------------- */

  private async findOwn(
    db: Db,
    branchId: string | null,
  ): Promise<AdvancePolicy | undefined> {
    const query = db('adv_policies').withSchema(APP);

    if (branchId) {
      void query.where({ branch_id: branchId });
    } else {
      void query.whereNull('branch_id');
    }

    const row = await query.select<AdvancePolicy[]>('*').first();

    return row;
  }
}
