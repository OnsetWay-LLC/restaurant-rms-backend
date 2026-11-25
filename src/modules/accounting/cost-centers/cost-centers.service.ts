import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { AuditLogService } from '../../system-tools/audit/audit-log.service';

import { AccScopeService } from '../n7/n7-scope.service';

import { CostCentersRepository } from './cost-centers.repository';
import type {
  CostCenter,
  CostCenterDefault,
  CostCenterNode,
} from './cost-centers.types';
import type {
  CreateCostCenterDto,
  ListCostCentersQueryDto,
  SetCostCenterDefaultDto,
  UpdateCostCenterDto,
} from './dto/cost-centers.dto';

const MANAGE = 'acc.cost_center.manage';
const MAX_LEVEL = 8;

/*
 * Cost centres (SRS ORG-010, consumed by ACC). Never deleted (BR-ORG-08):
 * a centre is deactivated, which hides it from new tagging but keeps it in
 * the historical reports.
 */
@Injectable()
export class CostCentersService {
  constructor(
    private readonly repository: CostCentersRepository,
    private readonly scope: AccScopeService,
    private readonly auditLog: AuditLogService,
  ) {}

  async list(
    query: ListCostCentersQueryDto,
  ): Promise<CostCenter[] | CostCenterNode[]> {
    const rows = await this.repository.list(query.status, query.branch_id);

    return query.view === 'flat' ? rows : this.toTree(rows);
  }

  get(id: string): Promise<CostCenter> {
    return this.mustFind(id);
  }

  async create(
    dto: CreateCostCenterDto,
    user: AuthenticatedUserContext,
  ): Promise<CostCenter> {
    await this.assertManage(user, dto.branch_id ?? null);

    const code = dto.code.trim();

    if (code.length === 0) {
      throw new UnprocessableEntityException({
        code: 'COST_CENTER_CODE_REQUIRED',
        message: 'The cost centre code is required.',
      });
    }

    if (await this.repository.findByCode(code)) {
      throw new ConflictException({
        code: 'COST_CENTER_CODE_DUPLICATE',
        message: 'A cost centre with this code already exists.',
      });
    }

    let level = 1;
    let branchId = dto.branch_id ?? null;

    if (dto.parent_id) {
      const parent = await this.mustFind(dto.parent_id);

      if (parent.status !== 'active') {
        throw new UnprocessableEntityException({
          code: 'COST_CENTER_PARENT_INACTIVE',
          message: 'The parent cost centre is inactive.',
        });
      }

      if (branchId && parent.branch_id && parent.branch_id !== branchId) {
        throw new UnprocessableEntityException({
          code: 'COST_CENTER_BRANCH_MISMATCH',
          message:
            'A child cost centre must belong to the same branch as its parent.',
        });
      }

      branchId = branchId ?? parent.branch_id;
      level = parent.level_no + 1;

      if (level > MAX_LEVEL) {
        throw new UnprocessableEntityException({
          code: 'COST_CENTER_TOO_DEEP',
          message: 'The cost centre tree is limited to 8 levels.',
        });
      }
    }

    const row = await this.repository.insert({
      branch_id: branchId,
      parent_id: dto.parent_id ?? null,
      code,
      name_ar: dto.name_ar.trim(),
      name_en: dto.name_en?.trim() ?? null,
      level_no: level,
      status: 'active',
      created_by: user.claims.sub,
    });

    await this.auditLog.record({
      module: 'ACC',
      action: 'cost_center.create',
      entityType: 'cost_center',
      entityId: row.id,
      actorUserId: user.claims.sub,
      branchId,
      after: { code: row.code, name_ar: row.name_ar },
    });

    return row;
  }

  async update(
    id: string,
    dto: UpdateCostCenterDto,
    user: AuthenticatedUserContext,
  ): Promise<CostCenter> {
    const current = await this.mustFind(id);

    await this.assertManage(user, current.branch_id);

    const data: Record<string, unknown> = { updated_by: user.claims.sub };

    if (dto.name_ar !== undefined) data.name_ar = dto.name_ar.trim();
    if (dto.name_en !== undefined) data.name_en = dto.name_en.trim();
    if (dto.status !== undefined) data.status = dto.status;

    const row = await this.repository.update(id, data);

    await this.auditLog.record({
      module: 'ACC',
      action: dto.status ? `cost_center.${dto.status}` : 'cost_center.update',
      entityType: 'cost_center',
      entityId: id,
      actorUserId: user.claims.sub,
      branchId: current.branch_id,
      before: { status: current.status, name_ar: current.name_ar },
      after: { status: row.status, name_ar: row.name_ar },
    });

    return row;
  }

  /* ------------------------------- defaults ------------------------------ */

  listDefaults(): Promise<CostCenterDefault[]> {
    return this.repository.listDefaults();
  }

  async setDefault(
    dto: SetCostCenterDefaultDto,
    user: AuthenticatedUserContext,
  ): Promise<CostCenterDefault[]> {
    const account = await this.repository.accountBook(dto.account_id);

    if (!account) {
      throw new NotFoundException({
        code: 'ACCOUNT_NOT_FOUND',
        message: 'Account was not found.',
      });
    }

    await this.assertManage(user, account.book_branch_id);

    const centre = await this.mustFind(dto.cost_center_id);

    if (centre.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'COST_CENTER_INACTIVE',
        message: 'The cost centre is inactive.',
      });
    }

    await this.repository.upsertDefault(
      dto.account_id,
      dto.branch_id ?? null,
      dto.cost_center_id,
      user.claims.sub,
    );

    return this.repository.listDefaults();
  }

  async removeDefault(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<{ removed: boolean }> {
    await this.assertManage(user, null);

    const removed = await this.repository.deleteDefault(id);

    if (removed === 0) {
      throw new NotFoundException({
        code: 'COST_CENTER_DEFAULT_NOT_FOUND',
        message: 'Default was not found.',
      });
    }

    return { removed: true };
  }

  /* -------------------------------- helpers ------------------------------- */

  private async mustFind(id: string): Promise<CostCenter> {
    const row = await this.repository.find(id);

    if (!row) {
      throw new NotFoundException({
        code: 'COST_CENTER_NOT_FOUND',
        message: 'Cost centre was not found.',
      });
    }

    return row;
  }

  private async assertManage(
    user: AuthenticatedUserContext,
    branchId: string | null,
  ): Promise<void> {
    if (branchId) {
      await this.scope.assertWrite(user, MANAGE, branchId);

      return;
    }

    if (!this.scope.isRestaurantWide(user, MANAGE)) {
      throw new UnprocessableEntityException({
        code: 'COST_CENTER_SCOPE',
        message: 'A company-wide cost centre needs a restaurant-wide role.',
      });
    }
  }

  private toTree(rows: CostCenter[]): CostCenterNode[] {
    const nodes = new Map<string, CostCenterNode>(
      rows.map((row) => [row.id, { ...row, children: [] }]),
    );
    const roots: CostCenterNode[] = [];

    for (const node of nodes.values()) {
      const parent = node.parent_id ? nodes.get(node.parent_id) : undefined;

      if (parent) {
        parent.children.push(node);
      } else {
        roots.push(node);
      }
    }

    return roots;
  }
}
