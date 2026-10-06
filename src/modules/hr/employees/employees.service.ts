import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';

import { CreateEmployeeDto } from './dto/create-employee.dto';
import { LinkEmployeeUserDto } from './dto/link-employee-user.dto';
import { ListEmployeesQueryDto } from './dto/list-employees-query.dto';
import { UpdateAttendanceMethodDto } from './dto/update-attendance-method.dto';
import { UpdateEmployeeDto } from './dto/update-employee.dto';

import { EmployeesRepository } from './employees.repository';

import type {
  BranchLookupRow,
  HrEmployee,
  HrEmployeeDetail,
  HrEmployeeListResult,
  UpdateHrEmployeeRecord,
} from './employees.types';

function hasPostgresCode(error: unknown, code: string): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }

  return (error as { code?: unknown }).code === code;
}

@Injectable()
export class EmployeesService {
  constructor(private readonly employeesRepository: EmployeesRepository) {}

  /*
   * FR-HRM-001 — create an employee file (status active).
   */
  async createEmployee(
    dto: CreateEmployeeDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<HrEmployee> {
    assertBranchInScope(scope, dto.branch_id);

    const branch = await this.getActiveBranch(dto.branch_id);

    if (dto.position_id) {
      await this.assertActivePosition(dto.position_id);
    }

    const nationalId = dto.national_id.trim();

    if (await this.employeesRepository.nationalIdExists(nationalId)) {
      throw this.duplicateNationalId();
    }

    try {
      return await this.employeesRepository.create({
        branch_id: dto.branch_id,
        full_name: dto.full_name.trim(),
        national_id: nationalId,
        date_of_birth: dto.date_of_birth ?? null,
        gender: dto.gender ?? null,
        nationality: dto.nationality ?? null,
        hire_date: dto.hire_date,
        termination_date: null,
        employment_status: 'active',
        position_id: dto.position_id ?? null,
        attendance_method: dto.attendance_method ?? null,
        social_security_enrolled: dto.social_security_enrolled ?? true,
        bank_name: dto.bank_name ?? null,
        bank_iban: dto.bank_iban ?? null,
        base_salary: String(dto.base_salary ?? 0),
        currency_code: (
          dto.currency_code ?? branch.currency_code
        ).toUpperCase(),
        photo_url: dto.photo_url ?? null,
        created_by: actorUserId,
      });
    } catch (error) {
      throw this.mapUniqueViolation(error);
    }
  }

  async getEmployees(
    query: ListEmployeesQueryDto,
    scope: DataScope,
  ): Promise<HrEmployeeListResult> {
    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const filters = {
      branch_id: query.branch_id,
      employment_status: query.employment_status,
      position_id: query.position_id,
      search: query.search?.trim() || undefined,
      limit,
      offset: (page - 1) * limit,
    };

    const [items, total] = await Promise.all([
      this.employeesRepository.findPage(filters, scope),
      this.employeesRepository.count(filters, scope),
    ]);

    return { items, total, page, limit };
  }

  async getEmployee(id: string, scope: DataScope): Promise<HrEmployee> {
    const employee = await this.employeesRepository.findById(id);

    if (!employee) {
      throw this.employeeNotFound();
    }

    assertBranchInScope(scope, employee.branch_id);

    return employee;
  }

  /*
   * GET /hr/employees/:id — the file plus the linked system user.
   */
  async getEmployeeDetail(
    id: string,
    scope: DataScope,
  ): Promise<HrEmployeeDetail> {
    const employee = await this.getEmployee(id, scope);
    const user = await this.employeesRepository.findLinkedUser(id);

    return { ...employee, user: user ?? null };
  }

  /*
   * FR-HRM-001 — link the employee to a system user (optional for
   * staff who never sign in). One user per employee and one employee
   * per user.
   */
  async linkUser(
    id: string,
    dto: LinkEmployeeUserDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<HrEmployeeDetail> {
    const employee = await this.getEmployee(id, scope);
    const userId = dto.user_id ?? null;

    if (userId) {
      if (employee.employment_status === 'terminated') {
        throw new UnprocessableEntityException({
          code: 'EMPLOYEE_TERMINATED',
          message: 'A terminated employee cannot be linked to a user.',
        });
      }

      const user = await this.employeesRepository.findUser(userId);

      if (!user) {
        throw new UnprocessableEntityException({
          code: 'USER_NOT_FOUND',
          message: 'User was not found.',
        });
      }

      if (user.employee_id && user.employee_id !== id) {
        throw new ConflictException({
          code: 'USER_ALREADY_LINKED',
          message: 'This user is already linked to another employee.',
          employee_id: user.employee_id,
        });
      }
    }

    try {
      await this.employeesRepository.linkUser(id, userId);
    } catch (error) {
      if (hasPostgresCode(error, '23505')) {
        throw new ConflictException({
          code: 'USER_ALREADY_LINKED',
          message: 'This user is already linked to another employee.',
        });
      }

      throw error;
    }

    await this.employeesRepository.update(id, {
      updated_by: actorUserId,
      updated_at: new Date(),
    });

    return this.getEmployeeDetail(id, scope);
  }

  /*
   * FR-HRM-001 — partial update. No hard delete (BR-HRM-02):
   * employment_status = terminated instead.
   */
  async updateEmployee(
    id: string,
    dto: UpdateEmployeeDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<HrEmployee> {
    const current = await this.getEmployee(id, scope);

    const record: UpdateHrEmployeeRecord = {};

    if (dto.full_name !== undefined) {
      record.full_name = dto.full_name.trim();
    }

    if (dto.national_id !== undefined) {
      const nationalId = dto.national_id.trim();

      if (await this.employeesRepository.nationalIdExists(nationalId, id)) {
        throw this.duplicateNationalId();
      }

      record.national_id = nationalId;
    }

    if (dto.branch_id !== undefined && dto.branch_id !== current.branch_id) {
      /*
       * Moving to another branch requires scope on the target branch.
       */
      assertBranchInScope(scope, dto.branch_id);
      await this.getActiveBranch(dto.branch_id);
      record.branch_id = dto.branch_id;
    }

    if (dto.position_id !== undefined) {
      if (dto.position_id !== null) {
        await this.assertActivePosition(dto.position_id);
      }

      record.position_id = dto.position_id;
    }

    if (dto.hire_date !== undefined) record.hire_date = dto.hire_date;
    if (dto.date_of_birth !== undefined)
      record.date_of_birth = dto.date_of_birth;
    if (dto.gender !== undefined) record.gender = dto.gender;
    if (dto.nationality !== undefined) record.nationality = dto.nationality;
    if (dto.attendance_method !== undefined) {
      record.attendance_method = dto.attendance_method;
    }
    if (dto.social_security_enrolled !== undefined) {
      record.social_security_enrolled = dto.social_security_enrolled;
    }
    if (dto.bank_name !== undefined) record.bank_name = dto.bank_name;
    if (dto.bank_iban !== undefined) record.bank_iban = dto.bank_iban;
    if (dto.photo_url !== undefined) record.photo_url = dto.photo_url;

    if (dto.base_salary !== undefined) {
      record.base_salary = String(dto.base_salary);
    }

    if (dto.currency_code !== undefined) {
      record.currency_code = dto.currency_code.toUpperCase();
    }

    this.applyStatusChange(current, dto, record);

    if (Object.keys(record).length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one field is required.',
      });
    }

    record.updated_by = actorUserId;
    record.updated_at = new Date();

    let updated: HrEmployee | undefined;

    try {
      updated = await this.employeesRepository.update(id, record);
    } catch (error) {
      throw this.mapUniqueViolation(error);
    }

    if (!updated) {
      throw this.employeeNotFound();
    }

    return updated;
  }

  /*
   * FR-HRM-005 — attendance method only.
   */
  async updateAttendanceMethod(
    id: string,
    dto: UpdateAttendanceMethodDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<HrEmployee> {
    await this.getEmployee(id, scope);

    const updated = await this.employeesRepository.update(id, {
      attendance_method: dto.attendance_method,
      updated_by: actorUserId,
      updated_at: new Date(),
    });

    if (!updated) {
      throw this.employeeNotFound();
    }

    return updated;
  }

  /*
   * FR-HRM-001 — terminated requires a termination date (not before
   * the hire date). Any other status clears the termination date.
   */
  private applyStatusChange(
    current: HrEmployee,
    dto: UpdateEmployeeDto,
    record: UpdateHrEmployeeRecord,
  ): void {
    const status = dto.employment_status ?? current.employment_status;
    const hireDate = this.toDateString(dto.hire_date ?? current.hire_date);

    if (status === 'terminated') {
      const terminationDate =
        dto.termination_date ?? current.termination_date ?? null;

      if (!terminationDate) {
        throw new UnprocessableEntityException({
          code: 'TERMINATION_DATE_REQUIRED',
          message: 'termination_date is required for terminated employees.',
        });
      }

      if (this.toDateString(terminationDate) < hireDate) {
        throw new UnprocessableEntityException({
          code: 'INVALID_TERMINATION_DATE',
          message: 'termination_date cannot be before hire_date.',
        });
      }

      if (dto.employment_status !== undefined) {
        record.employment_status = 'terminated';
      }

      if (dto.termination_date !== undefined) {
        record.termination_date = dto.termination_date;
      }

      return;
    }

    if (dto.termination_date !== undefined) {
      throw new UnprocessableEntityException({
        code: 'TERMINATION_DATE_NOT_ALLOWED',
        message: 'termination_date is only allowed when terminated.',
      });
    }

    if (dto.employment_status !== undefined) {
      record.employment_status = dto.employment_status;

      if (current.termination_date) {
        record.termination_date = null;
      }
    }
  }

  /*
   * pg returns DATE columns as JS Date objects; compare as YYYY-MM-DD.
   */
  private toDateString(value: unknown): string {
    if (value instanceof Date) {
      return value.toISOString().slice(0, 10);
    }

    return String(value).slice(0, 10);
  }

  private async getActiveBranch(branchId: string): Promise<BranchLookupRow> {
    const branch = await this.employeesRepository.findBranch(branchId);

    if (!branch || branch.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found or is inactive.',
      });
    }

    return branch;
  }

  private async assertActivePosition(positionId: string): Promise<void> {
    if (!(await this.employeesRepository.activePositionExists(positionId))) {
      throw new UnprocessableEntityException({
        code: 'POSITION_NOT_FOUND',
        message: 'Position was not found or is inactive.',
      });
    }
  }

  private mapUniqueViolation(error: unknown): unknown {
    if (hasPostgresCode(error, '23505')) {
      return this.duplicateNationalId();
    }

    return error;
  }

  private duplicateNationalId(): ConflictException {
    return new ConflictException({
      code: 'DUPLICATE_NATIONAL_ID',
      message: 'An employee with this national ID already exists.',
    });
  }

  private employeeNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'EMPLOYEE_NOT_FOUND',
      message: 'Employee was not found.',
    });
  }
}
