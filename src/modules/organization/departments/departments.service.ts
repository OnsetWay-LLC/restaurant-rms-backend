import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { tryHardDelete } from '../../../common/database/hard-delete';
import type { DeleteOutcome } from '../../../common/database/hard-delete';

import { CreateDepartmentDto } from './dto/create-department.dto';
import { ListDepartmentsQueryDto } from './dto/list-departments-query.dto';
import { UpdateDepartmentDto } from './dto/update-department.dto';

import { DepartmentsRepository } from './departments.repository';

import type {
  OrgDepartment,
  OrgDepartmentView,
  UpdateOrgDepartmentRecord,
} from './departments.types';

/*
 * Departments (org_departments) — used by positions (FR-HRM-004).
 * Rules:
 * - a department without branch_id is restaurant-wide;
 * - a child department has the same branch as its parent, or its
 *   parent is restaurant-wide;
 * - the tree has no cycles;
 * - no delete (positions and employees reference departments).
 */
@Injectable()
export class DepartmentsService {
  constructor(private readonly departmentsRepository: DepartmentsRepository) {}

  getDepartments(
    query: ListDepartmentsQueryDto,
    scope: DataScope,
  ): Promise<OrgDepartmentView[]> {
    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
    }

    return this.departmentsRepository.findAll(
      {
        branch_id: query.branch_id,
        search: query.search?.trim() || undefined,
        status: query.status ?? 'active',
      },
      scope,
    );
  }

  async getDepartment(
    id: string,
    scope: DataScope,
  ): Promise<OrgDepartmentView> {
    const department = await this.departmentsRepository.findViewById(id);

    if (!department) {
      throw this.departmentNotFound();
    }

    if (department.branch_id) {
      assertBranchInScope(scope, department.branch_id);
    }

    return department;
  }

  async createDepartment(dto: CreateDepartmentDto): Promise<OrgDepartmentView> {
    const name = dto.name.trim();
    const branchId = dto.branch_id ?? null;
    const parentId = dto.parent_department_id ?? null;

    if (branchId) {
      await this.assertActiveBranch(branchId);
    }

    if (parentId) {
      const parent = await this.getParent(parentId);
      this.assertParentBranch(parent, branchId);
    }

    if (dto.manager_employee_id) {
      await this.assertManager(dto.manager_employee_id);
    }

    if (await this.departmentsRepository.nameExists(name, branchId, parentId)) {
      throw this.duplicateName();
    }

    const created = await this.departmentsRepository.create({
      name,
      branch_id: branchId,
      parent_department_id: parentId,
      manager_employee_id: dto.manager_employee_id ?? null,
    });

    return this.getView(created.id);
  }

  async updateDepartment(
    id: string,
    dto: UpdateDepartmentDto,
  ): Promise<OrgDepartmentView> {
    const current = await this.departmentsRepository.findById(id);

    if (!current) {
      throw this.departmentNotFound();
    }

    const record: UpdateOrgDepartmentRecord = {};

    const branchId =
      dto.branch_id !== undefined ? dto.branch_id : current.branch_id;
    const parentId =
      dto.parent_department_id !== undefined
        ? dto.parent_department_id
        : current.parent_department_id;
    const name = dto.name !== undefined ? dto.name.trim() : current.name;

    if (dto.name !== undefined) {
      record.name = name;
    }

    if (dto.branch_id !== undefined && dto.branch_id !== current.branch_id) {
      if (dto.branch_id !== null) {
        await this.assertActiveBranch(dto.branch_id);

        const outside =
          await this.departmentsRepository.countChildrenOutsideBranch(
            id,
            dto.branch_id,
          );

        if (outside > 0) {
          throw new UnprocessableEntityException({
            code: 'CHILD_BRANCH_MISMATCH',
            message:
              'Some sub-departments belong to another branch or to the whole restaurant.',
            children_count: outside,
          });
        }
      }

      record.branch_id = dto.branch_id;
    }

    if (dto.parent_department_id !== undefined) {
      if (dto.parent_department_id !== null) {
        if (dto.parent_department_id === id) {
          throw this.circular();
        }

        const ancestors = await this.departmentsRepository.findAncestorIds(
          dto.parent_department_id,
        );

        if (ancestors.includes(id)) {
          throw this.circular();
        }
      }

      record.parent_department_id = dto.parent_department_id;
    }

    if (
      parentId &&
      (record.branch_id !== undefined ||
        record.parent_department_id !== undefined)
    ) {
      const parent = await this.getParent(parentId);
      this.assertParentBranch(parent, branchId);
    }

    if (dto.manager_employee_id !== undefined) {
      if (dto.manager_employee_id !== null) {
        await this.assertManager(dto.manager_employee_id);
      }

      record.manager_employee_id = dto.manager_employee_id;
    }

    if (Object.keys(record).length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one field is required.',
      });
    }

    if (
      (record.name !== undefined ||
        record.branch_id !== undefined ||
        record.parent_department_id !== undefined) &&
      (await this.departmentsRepository.nameExists(
        name,
        branchId,
        parentId,
        id,
      ))
    ) {
      throw this.duplicateName();
    }

    record.updated_at = new Date();

    const updated = await this.departmentsRepository.update(id, record);

    if (!updated) {
      throw this.departmentNotFound();
    }

    return this.getView(id);
  }

  private async getView(id: string): Promise<OrgDepartmentView> {
    const view = await this.departmentsRepository.findViewById(id);

    if (!view) {
      throw this.departmentNotFound();
    }

    return view;
  }

  /*
   * Pending_Changes A — DELETE /org/departments/:id.
   * Its sub-departments and positions must go first. Never used →
   * deleted; has history → archived.
   */
  async deleteDepartment(id: string): Promise<DeleteOutcome> {
    const department = await this.departmentsRepository.findById(id);

    if (!department) {
      throw new NotFoundException({
        code: 'DEPARTMENT_NOT_FOUND',
        message: 'Department was not found.',
      });
    }

    if (department.archived_at) {
      return { archived: true };
    }

    const inUse = await this.departmentsRepository.countInUse(id);

    if (inUse.sub_departments > 0 || inUse.positions > 0) {
      throw new ConflictException({
        code: 'DEPARTMENT_IN_USE',
        message: 'Delete or move its sub-departments and positions first.',
        ...inUse,
      });
    }

    return this.departmentsRepository.transaction(async (trx) => {
      if (await tryHardDelete(trx, 'org_departments', id)) {
        return { deleted: true as const };
      }

      await this.departmentsRepository.archive(trx, id);

      return { archived: true as const };
    });
  }

  /*
   * POST /org/departments/:id/restore (A11). Archived → active again.
   */
  async restoreDepartment(id: string): Promise<OrgDepartmentView> {
    const department = await this.departmentsRepository.findById(id);

    if (!department) {
      throw this.departmentNotFound();
    }

    if (!department.archived_at) {
      throw new ConflictException({
        code: 'NOT_ARCHIVED',
        message: 'This department is not archived.',
      });
    }

    if (department.parent_department_id) {
      const parent = await this.departmentsRepository.findById(
        department.parent_department_id,
      );

      if (!parent || parent.archived_at) {
        throw new ConflictException({
          code: 'PARENT_ARCHIVED',
          message: 'The parent department is archived. Restore it first.',
        });
      }
    }

    if (
      await this.departmentsRepository.nameExists(
        department.name,
        department.branch_id,
        department.parent_department_id,
        department.id,
      )
    ) {
      throw new ConflictException({
        code: 'CODE_TAKEN',
        message: 'An active department with the same name already exists.',
      });
    }

    await this.departmentsRepository.restore(id);

    return this.getView(id);
  }

  private async getParent(parentId: string): Promise<OrgDepartment> {
    const parent = await this.departmentsRepository.findById(parentId);

    if (!parent || parent.archived_at) {
      throw new UnprocessableEntityException({
        code: 'PARENT_DEPARTMENT_NOT_FOUND',
        message: 'Parent department was not found.',
      });
    }

    return parent;
  }

  private assertParentBranch(
    parent: OrgDepartment,
    branchId: string | null,
  ): void {
    if (parent.branch_id !== null && parent.branch_id !== branchId) {
      throw new UnprocessableEntityException({
        code: 'PARENT_BRANCH_MISMATCH',
        message:
          'A sub-department must be in the same branch as its parent (or under a restaurant-wide department).',
      });
    }
  }

  private async assertActiveBranch(branchId: string): Promise<void> {
    const branch = await this.departmentsRepository.findBranch(branchId);

    if (!branch || branch.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found or is inactive.',
      });
    }
  }

  private async assertManager(employeeId: string): Promise<void> {
    const manager = await this.departmentsRepository.findManager(employeeId);

    if (!manager || manager.employment_status === 'terminated') {
      throw new UnprocessableEntityException({
        code: 'MANAGER_NOT_FOUND',
        message: 'Manager employee was not found or is terminated.',
      });
    }
  }

  private circular(): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'CIRCULAR_HIERARCHY',
      message:
        'A department cannot be under itself or under one of its own sub-departments.',
    });
  }

  private duplicateName(): ConflictException {
    return new ConflictException({
      code: 'DEPARTMENT_NAME_DUPLICATE',
      message: 'A department with this name already exists at this level.',
    });
  }

  private departmentNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'DEPARTMENT_NOT_FOUND',
      message: 'Department was not found.',
    });
  }
}
