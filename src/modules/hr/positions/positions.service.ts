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

import { CreatePositionDto } from './dto/create-position.dto';
import { ListPositionsQueryDto } from './dto/list-positions-query.dto';
import { OrgChartQueryDto } from './dto/org-chart-query.dto';
import { UpdatePositionDto } from './dto/update-position.dto';

import { PositionsRepository } from './positions.repository';

import type {
  HrPosition,
  HrPositionListResult,
  OrgChartEmployee,
  OrgChartNode,
  OrgChartResult,
  UpdateHrPositionRecord,
} from './positions.types';

@Injectable()
export class PositionsService {
  constructor(private readonly positionsRepository: PositionsRepository) {}

  /*
   * FR-HRM-004 — create a position.
   * A brand-new position cannot form a cycle (nothing points to it yet);
   * the parent must exist and be active.
   */
  async createPosition(
    dto: CreatePositionDto,
    actorUserId: string,
  ): Promise<HrPosition> {
    if (dto.department_id) {
      const exists = await this.positionsRepository.departmentExists(
        dto.department_id,
      );

      if (!exists) {
        throw new UnprocessableEntityException({
          code: 'DEPARTMENT_NOT_FOUND',
          message: 'Department was not found.',
        });
      }
    }

    if (dto.reports_to_position_id) {
      const parent = await this.positionsRepository.findById(
        dto.reports_to_position_id,
      );

      if (!parent || !parent.active) {
        throw new UnprocessableEntityException({
          code: 'PARENT_POSITION_NOT_FOUND',
          message: 'Reports-to position was not found or is inactive.',
        });
      }
    }

    return this.positionsRepository.create({
      title: dto.title.trim(),
      department_id: dto.department_id ?? null,
      reports_to_position_id: dto.reports_to_position_id ?? null,
      grade_level: dto.grade_level ?? null,
      created_by: actorUserId,
    });
  }

  /*
   * FR-HRM-004 — partial update.
   * - a new parent must be active and must not be the position itself
   *   or one of its descendants (422 CIRCULAR_HIERARCHY, BR-HRM-05);
   * - deactivating is refused while active employees or active child
   *   positions still use it (409 POSITION_IN_USE).
   */
  async updatePosition(
    id: string,
    dto: UpdatePositionDto,
    actorUserId: string,
  ): Promise<HrPosition> {
    const current = await this.getPosition(id);
    const record: UpdateHrPositionRecord = {};

    if (dto.title !== undefined) {
      record.title = dto.title.trim();
    }

    if (dto.department_id !== undefined) {
      if (
        dto.department_id !== null &&
        !(await this.positionsRepository.departmentExists(dto.department_id))
      ) {
        throw new UnprocessableEntityException({
          code: 'DEPARTMENT_NOT_FOUND',
          message: 'Department was not found.',
        });
      }

      record.department_id = dto.department_id;
    }

    if (dto.reports_to_position_id !== undefined) {
      if (dto.reports_to_position_id !== null) {
        await this.assertValidParent(id, dto.reports_to_position_id);
      }

      record.reports_to_position_id = dto.reports_to_position_id;
    }

    if (dto.grade_level !== undefined) {
      record.grade_level = dto.grade_level;
    }

    if (dto.active !== undefined && dto.active !== current.active) {
      if (!dto.active) {
        const usage = await this.positionsRepository.getUsage(id);

        if (usage.active_employees > 0 || usage.active_children > 0) {
          throw new ConflictException({
            code: 'POSITION_IN_USE',
            message:
              'Move the employees and child positions first, then deactivate.',
            ...usage,
          });
        }
      }

      record.active = dto.active;
    }

    if (Object.keys(record).length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_UPDATE',
        message: 'At least one field is required.',
      });
    }

    record.updated_by = actorUserId;
    record.updated_at = new Date();

    const updated = await this.positionsRepository.update(id, record);

    if (!updated) {
      throw this.positionNotFound();
    }

    return updated;
  }

  async getPositions(
    query: ListPositionsQueryDto,
  ): Promise<HrPositionListResult> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const search = query.search?.trim() || undefined;

    const status = query.status ?? 'active';
    const [items, total] = await Promise.all([
      this.positionsRepository.findPage(
        search,
        limit,
        (page - 1) * limit,
        status,
      ),
      this.positionsRepository.count(search, status),
    ]);

    return { items, total, page, limit };
  }

  async getPosition(id: string): Promise<HrPosition> {
    const position = await this.positionsRepository.findById(id);

    if (!position) {
      throw this.positionNotFound();
    }

    return position;
  }

  private async assertValidParent(id: string, parentId: string): Promise<void> {
    const circular = new UnprocessableEntityException({
      code: 'CIRCULAR_HIERARCHY',
      message:
        'A position cannot report to itself or to one of its own sub-positions.',
    });

    if (parentId === id) {
      throw circular;
    }

    const parent = await this.positionsRepository.findById(parentId);

    if (!parent || !parent.active) {
      throw new UnprocessableEntityException({
        code: 'PARENT_POSITION_NOT_FOUND',
        message: 'Reports-to position was not found or is inactive.',
      });
    }

    const ancestors = await this.positionsRepository.findAncestorIds(parentId);

    if (ancestors.includes(id)) {
      throw circular;
    }
  }

  /*
   * Pending_Changes A — DELETE /hr/positions/:id.
   * Refused while employees hold it or active positions report to it.
   * Never used → deleted; has history → archived.
   */
  async deletePosition(
    id: string,
    actorUserId: string,
  ): Promise<DeleteOutcome> {
    const position = await this.positionsRepository.findById(id);

    if (!position) {
      throw this.positionNotFound();
    }

    if (position.archived_at) {
      return { archived: true };
    }

    const usage = await this.positionsRepository.getUsage(id);

    if (usage.active_employees > 0 || usage.active_children > 0) {
      throw new ConflictException({
        code: 'POSITION_IN_USE',
        message:
          'Employees hold this position or other positions report to it.',
        ...usage,
      });
    }

    return this.positionsRepository.transaction(async (trx) => {
      if (await tryHardDelete(trx, 'hr_positions', id)) {
        return { deleted: true as const };
      }

      await this.positionsRepository.archive(trx, id, actorUserId);

      return { archived: true as const };
    });
  }

  /*
   * POST /hr/positions/:id/restore — an archived position comes back
   * active. Its reports-to position must be active (restore it first).
   */
  async restorePosition(id: string, actorUserId: string): Promise<HrPosition> {
    const position = await this.positionsRepository.findById(id);

    if (!position) {
      throw this.positionNotFound();
    }

    if (!position.archived_at) {
      throw new ConflictException({
        code: 'POSITION_NOT_ARCHIVED',
        message: 'The position is not archived.',
      });
    }

    if (position.reports_to_position_id) {
      const parent = await this.positionsRepository.findById(
        position.reports_to_position_id,
      );

      if (!parent || !parent.active) {
        throw new ConflictException({
          code: 'PARENT_POSITION_ARCHIVED',
          message:
            'The position it reports to is archived or inactive; restore it first or change reports_to_position_id.',
          reports_to_position_id: position.reports_to_position_id,
        });
      }
    }

    await this.positionsRepository.restore(id, actorUserId);

    return this.getPosition(id);
  }

  private positionNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'POSITION_NOT_FOUND',
      message: 'Position was not found.',
    });
  }

  /*
   * FR-HRM-004 — org chart tree.
   * Positions are restaurant-wide; employees are limited to the
   * user's branch scope (FR-SEC-004).
   */
  async getOrgChart(
    query: OrgChartQueryDto,
    scope: DataScope,
  ): Promise<OrgChartResult> {
    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
    }

    const [positions, employees] = await Promise.all([
      this.positionsRepository.findActivePositions(),
      this.positionsRepository.findOrgChartEmployees(scope, query.branch_id),
    ]);

    const employeesByPosition = new Map<string, OrgChartEmployee[]>();

    for (const employee of employees) {
      const list = employeesByPosition.get(employee.position_id) ?? [];

      list.push({
        id: employee.id,
        employee_code: employee.employee_code,
        full_name: employee.full_name,
        branch_id: employee.branch_id,
        employment_status: employee.employment_status,
      });

      employeesByPosition.set(employee.position_id, list);
    }

    const nodes = new Map<string, OrgChartNode>();

    for (const position of positions) {
      nodes.set(position.id, {
        id: position.id,
        title: position.title,
        department_id: position.department_id,
        grade_level: position.grade_level,
        employees: employeesByPosition.get(position.id) ?? [],
        direct_reports_count: 0,
        children: [],
      });
    }

    const roots: OrgChartNode[] = [];

    for (const position of positions) {
      const node = nodes.get(position.id) as OrgChartNode;
      const parent = position.reports_to_position_id
        ? nodes.get(position.reports_to_position_id)
        : undefined;

      /*
       * A parent that is inactive (or missing) → shown as a root.
       */
      if (parent) {
        parent.children.push(node);
      } else {
        roots.push(node);
      }
    }

    for (const node of nodes.values()) {
      node.direct_reports_count = node.children.reduce(
        (sum, child) => sum + child.employees.length,
        0,
      );
    }

    return {
      branch_id: query.branch_id ?? null,
      roots,
    };
  }
}
