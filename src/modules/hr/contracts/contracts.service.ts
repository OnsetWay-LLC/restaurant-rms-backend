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

import { CreateContractDto } from './dto/create-contract.dto';
import { ExpiringContractsQueryDto } from './dto/expiring-contracts-query.dto';
import { RenewContractDto } from './dto/renew-contract.dto';
import { TerminateContractDto } from './dto/terminate-contract.dto';

import { ContractsRepository } from './contracts.repository';
import type {
  ContractAllowances,
  ContractEmployeeRow,
  ContractType,
  ExpiringContractView,
  HrContract,
  HrContractRow,
  HrContractView,
} from './contracts.types';

function hasPostgresCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

function today(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');

  return `${y}-${m}-${d}`;
}

function dayBefore(date: string): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - 1);

  return value.toISOString().slice(0, 10);
}

/*
 * FR-HRM-003 — contracts.
 * - BR-HRM-04: one active contract per employee (DB partial index too).
 * - a renewal creates a new contract linked by previous_contract_id;
 *   the old one is closed (expired) and kept.
 * - the active contract's base_salary is copied to the employee file
 *   (the payroll source).
 * - expiry is applied on read/write until a scheduler exists.
 */
@Injectable()
export class ContractsService {
  constructor(private readonly contractsRepository: ContractsRepository) {}

  async createContract(
    employeeId: string,
    dto: CreateContractDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<HrContractView> {
    await this.contractsRepository.expireDue();

    const allowances = this.normalizeAllowances(dto.allowances);
    const endDate = dto.end_date ?? null;
    this.assertTypeDates(dto.contract_type, dto.start_date, endDate);

    const id = await this.contractsRepository.knex.transaction(async (trx) => {
      const employee = await this.getEmployee(employeeId, scope, trx);
      this.assertNotTerminated(employee);

      if (dto.start_date < employee.hire_date) {
        throw new UnprocessableEntityException({
          code: 'START_BEFORE_HIRE_DATE',
          message: 'start_date cannot be before the employee hire_date.',
        });
      }

      const isPast = endDate !== null && endDate < today();

      if (
        !isPast &&
        (await this.contractsRepository.findActiveId(trx, employeeId))
      ) {
        throw this.activeExists();
      }

      const created = await this.insert(trx, {
        employee_id: employeeId,
        contract_type: dto.contract_type,
        start_date: dto.start_date,
        end_date: endDate,
        base_salary: new Decimal(dto.base_salary).toFixed(4),
        currency_code: employee.currency_code,
        allowances: JSON.stringify(allowances),
        previous_contract_id: null,
        notes: dto.notes?.trim() || null,
        created_by: actorUserId,
        status: isPast ? 'expired' : 'active',
      });

      /* G1: a contract that starts later changes the salary on its start date */
      if (!isPast && dto.start_date <= today()) {
        await this.contractsRepository.syncEmployeeSalary(
          trx,
          employeeId,
          created.base_salary,
          actorUserId,
          created.id,
        );
      }

      return created.id;
    });

    return this.getContract(id, scope);
  }

  async getEmployeeContracts(
    employeeId: string,
    scope: DataScope,
  ): Promise<HrContractView[]> {
    await this.contractsRepository.expireDue();
    await this.getEmployee(employeeId, scope);

    const rows = await this.contractsRepository.findByEmployee(employeeId);

    return rows.map((row) => this.toView(row));
  }

  async getContract(id: string, scope: DataScope): Promise<HrContractView> {
    await this.contractsRepository.expireDue();

    const row = await this.contractsRepository.findById(id);

    if (!row) {
      throw this.contractNotFound();
    }

    await this.getEmployee(row.employee_id, scope);

    return this.toView(row);
  }

  /*
   * FR-HRM-003 — renew: the new contract starts after the old one
   * ends. A contract without end date gets end_date = start - 1 day.
   */
  async renewContract(
    id: string,
    dto: RenewContractDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<HrContractView> {
    await this.contractsRepository.expireDue();

    const newId = await this.contractsRepository.knex.transaction(
      async (trx) => {
        const old = await this.contractsRepository.findById(id, trx);

        if (!old) {
          throw this.contractNotFound();
        }

        const employee = await this.getEmployee(old.employee_id, scope, trx);
        this.assertNotTerminated(employee);

        if (old.status === 'terminated') {
          throw new UnprocessableEntityException({
            code: 'CONTRACT_TERMINATED',
            message: 'A terminated contract cannot be renewed.',
          });
        }

        if (old.renewed_by_contract_id) {
          throw new ConflictException({
            code: 'CONTRACT_ALREADY_RENEWED',
            message: 'This contract was already renewed.',
            renewed_by_contract_id: old.renewed_by_contract_id,
          });
        }

        const mustStartAfter = old.end_date ?? old.start_date;

        if (dto.start_date <= mustStartAfter) {
          throw new UnprocessableEntityException({
            code: 'INVALID_RENEWAL_START',
            message: `start_date must be after ${mustStartAfter}.`,
            must_start_after: mustStartAfter,
          });
        }

        const contractType = dto.contract_type ?? old.contract_type;
        const endDate = dto.end_date ?? null;
        this.assertTypeDates(contractType, dto.start_date, endDate);

        /*
         * Close the old contract first (one active contract).
         */
        await this.contractsRepository.update(trx, old.id, {
          status: 'expired',
          end_date: old.end_date ?? dayBefore(dto.start_date),
          updated_by: actorUserId,
          updated_at: new Date(),
        });

        const isPast = endDate !== null && endDate < today();

        if (
          !isPast &&
          (await this.contractsRepository.findActiveId(trx, employee.id))
        ) {
          throw this.activeExists();
        }

        const created = await this.insert(trx, {
          employee_id: employee.id,
          contract_type: contractType,
          start_date: dto.start_date,
          end_date: endDate,
          base_salary:
            dto.base_salary !== undefined
              ? new Decimal(dto.base_salary).toFixed(4)
              : old.base_salary,
          currency_code: old.currency_code,
          allowances: JSON.stringify(
            dto.allowances !== undefined
              ? this.normalizeAllowances(dto.allowances)
              : old.allowances,
          ),
          previous_contract_id: old.id,
          notes: dto.notes?.trim() || null,
          created_by: actorUserId,
          status: isPast ? 'expired' : 'active',
        });

        /* G1: the new salary applies from the new contract's start date, not before */
        if (!isPast && dto.start_date <= today()) {
          await this.contractsRepository.syncEmployeeSalary(
            trx,
            employee.id,
            created.base_salary,
            actorUserId,
            created.id,
          );
        }

        return created.id;
      },
    );

    return this.getContract(newId, scope);
  }

  async terminateContract(
    id: string,
    dto: TerminateContractDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<HrContractView> {
    await this.contractsRepository.expireDue();

    await this.contractsRepository.knex.transaction(async (trx) => {
      const contract = await this.contractsRepository.findById(id, trx);

      if (!contract) {
        throw this.contractNotFound();
      }

      await this.getEmployee(contract.employee_id, scope, trx);

      if (contract.status !== 'active') {
        throw new ConflictException({
          code: 'INVALID_CONTRACT_STATUS',
          message: `Only an active contract can be terminated (it is ${contract.status}).`,
          status: contract.status,
        });
      }

      if (
        dto.termination_date < contract.start_date ||
        (contract.end_date !== null && dto.termination_date > contract.end_date)
      ) {
        throw new UnprocessableEntityException({
          code: 'INVALID_TERMINATION_DATE',
          message: 'termination_date must be within the contract period.',
        });
      }

      await this.contractsRepository.update(trx, id, {
        status: 'terminated',
        termination_date: dto.termination_date,
        termination_reason: dto.reason.trim(),
        updated_by: actorUserId,
        updated_at: new Date(),
      });
    });

    return this.getContract(id, scope);
  }

  async getExpiring(
    query: ExpiringContractsQueryDto,
    scope: DataScope,
  ): Promise<{
    items: ExpiringContractView[];
    total: number;
    page: number;
    limit: number;
  }> {
    await this.contractsRepository.expireDue();

    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const filters = {
      within_days: query.within_days ?? 30,
      branch_id: query.branch_id,
      limit,
      offset: (page - 1) * limit,
    };

    const [rows, total] = await Promise.all([
      this.contractsRepository.findExpiring(filters, scope),
      this.contractsRepository.countExpiring(filters, scope),
    ]);

    return {
      items: rows.map((row) => ({
        ...this.toView(row),
        employee_code: row.employee_code,
        employee_full_name: row.employee_full_name,
        branch_id: row.branch_id,
      })),
      total,
      page,
      limit,
    };
  }

  private async insert(
    trx: Knex.Transaction,
    data: Parameters<ContractsRepository['create']>[1],
  ): Promise<HrContract> {
    try {
      return await this.contractsRepository.create(trx, data);
    } catch (error) {
      if (hasPostgresCode(error, '23505')) {
        throw this.activeExists();
      }

      throw error;
    }
  }

  private toView(row: HrContractRow): HrContractView {
    const allowances = row.allowances ?? {};
    const total = Object.values(allowances).reduce(
      (sum, value) => sum.plus(value),
      new Decimal(0),
    );

    return {
      id: row.id,
      employee_id: row.employee_id,
      contract_type: row.contract_type,
      start_date: row.start_date,
      end_date: row.end_date,
      base_salary: row.base_salary,
      currency_code: row.currency_code,
      allowances,
      allowances_total: total.toFixed(4),
      status: row.status,
      previous_contract_id: row.previous_contract_id,
      renewed_by_contract_id: row.renewed_by_contract_id ?? null,
      termination_date: row.termination_date,
      termination_reason: row.termination_reason,
      notes: row.notes,
      days_to_end:
        row.days_to_end === null || row.days_to_end === undefined
          ? null
          : Number(row.days_to_end),
      created_by: row.created_by,
      updated_by: row.updated_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  /*
   * fixed_term / probation need an end date; permanent has none.
   */
  private assertTypeDates(
    type: ContractType,
    startDate: string,
    endDate: string | null,
  ): void {
    if ((type === 'fixed_term' || type === 'probation') && !endDate) {
      throw new UnprocessableEntityException({
        code: 'END_DATE_REQUIRED',
        message: `end_date is required for a ${type} contract.`,
      });
    }

    if (type === 'permanent' && endDate) {
      throw new UnprocessableEntityException({
        code: 'END_DATE_NOT_ALLOWED',
        message: 'A permanent contract has no end_date.',
      });
    }

    if (endDate && endDate < startDate) {
      throw new UnprocessableEntityException({
        code: 'INVALID_CONTRACT_DATES',
        message: 'end_date cannot be before start_date.',
      });
    }
  }

  private normalizeAllowances(
    value: ContractAllowances | undefined,
  ): ContractAllowances {
    if (value === undefined) return {};

    const entries = Object.entries(value as Record<string, unknown>);
    const invalid = () =>
      new UnprocessableEntityException({
        code: 'INVALID_ALLOWANCES',
        message:
          'allowances must be { "name": amount } with up to 20 names and amounts ≥ 0.',
      });

    if (entries.length > 20) {
      throw invalid();
    }

    const result: ContractAllowances = {};

    for (const [rawName, amount] of entries) {
      const name = rawName.trim();

      if (
        !name ||
        name.length > 50 ||
        typeof amount !== 'number' ||
        !Number.isFinite(amount) ||
        amount < 0
      ) {
        throw invalid();
      }

      result[name] = Number(new Decimal(amount).toFixed(4));
    }

    return result;
  }

  private async getEmployee(
    employeeId: string,
    scope: DataScope,
    trx?: Knex.Transaction,
  ): Promise<ContractEmployeeRow> {
    const employee = await this.contractsRepository.findEmployee(
      employeeId,
      trx,
    );

    if (!employee) {
      throw new NotFoundException({
        code: 'EMPLOYEE_NOT_FOUND',
        message: 'Employee was not found.',
      });
    }

    assertBranchInScope(scope, employee.branch_id);

    return employee;
  }

  private assertNotTerminated(employee: ContractEmployeeRow): void {
    if (employee.employment_status === 'terminated') {
      throw new UnprocessableEntityException({
        code: 'EMPLOYEE_TERMINATED',
        message: 'The employee is terminated.',
      });
    }
  }

  private activeExists(): ConflictException {
    return new ConflictException({
      code: 'ACTIVE_CONTRACT_EXISTS',
      message:
        'The employee already has an active contract. Renew or terminate it first.',
    });
  }

  private contractNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'CONTRACT_NOT_FOUND',
      message: 'Contract was not found.',
    });
  }
}
