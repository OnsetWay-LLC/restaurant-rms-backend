import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import {
  applyBranchScope,
  assertBranchInScope,
  isBranchInScope,
} from '../../../../auth/authorization/data-scope';
import type { DataScope } from '../../../../auth/authorization/data-scope';
import { tryHardDelete } from '../../../../common/database/hard-delete';
import { DatabaseService } from '../../../../database/database.service';
import { OrgAuditService } from '../common/org-audit.service';
import { APP, pgCode, requireBranch } from '../common/org.util';
import type { Db } from '../common/org.util';
import type {
  CreateCostCenterDto,
  ListCostCentersQueryDto,
  UpdateCostCenterDto,
} from '../dto/org-ext.dto';

export interface CostCenter {
  id: string;
  branch_id: string;
  parent_cost_center_id: string | null;
  code: string;
  name_ar: string;
  name_en: string | null;
  description: string | null;
  level: number;
  status: 'active' | 'inactive';
  created_at: Date;
  updated_at: Date | null;
}

export interface CostCenterNode extends CostCenter {
  children: CostCenterNode[];
}

const COLUMNS = [
  'id',
  'branch_id',
  'parent_cost_center_id',
  'code',
  'name_ar',
  'name_en',
  'description',
  'level',
  'status',
  'created_at',
  'updated_at',
];

const MAX_LEVEL = 8;

/*
 * FR-ORG-010 / BR-ORG-08 - hierarchical cost centres per branch.
 * The table org_cost_centers is the shared master data: N7 (accounting)
 * tags journal lines with its ids and calls assertSelectable() when a new
 * document picks one. A centre that anything points to cannot be deleted
 * (the foreign keys decide) - it is deactivated instead.
 */
@Injectable()
export class CostCentersService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: OrgAuditService,
  ) {}

  async create(
    dto: CreateCostCenterDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<CostCenter> {
    assertBranchInScope(scope, dto.branch_id);

    const knex = this.databaseService.getConnection();
    const branch = await requireBranch(knex, dto.branch_id);
    const code = dto.code.trim().toUpperCase();

    return knex.transaction(async (trx) => {
      let level = 1;

      if (dto.parent_cost_center_id) {
        const parent = await this.require(trx, dto.parent_cost_center_id);

        if (parent.branch_id !== branch.id) {
          throw new UnprocessableEntityException({
            code: 'COST_CENTER_PARENT_OTHER_BRANCH',
            message: 'The parent cost centre belongs to another branch.',
          });
        }

        if (parent.status !== 'active') {
          throw new UnprocessableEntityException({
            code: 'COST_CENTER_PARENT_INACTIVE',
            message: 'The parent cost centre is inactive.',
          });
        }

        level = parent.level + 1;

        if (level > MAX_LEVEL) {
          throw new UnprocessableEntityException({
            code: 'COST_CENTER_TOO_DEEP',
            message: `Cost centres go at most ${MAX_LEVEL} levels deep.`,
          });
        }
      }

      let created: CostCenter;

      try {
        const [row] = await trx('org_cost_centers')
          .withSchema(APP)
          .insert({
            branch_id: branch.id,
            parent_cost_center_id: dto.parent_cost_center_id ?? null,
            code,
            name_ar: dto.name_ar.trim(),
            name_en: dto.name_en?.trim() || null,
            description: dto.description?.trim() || null,
            level,
            created_by: actorUserId,
          })
          .returning<CostCenter[]>(COLUMNS);

        created = row;
      } catch (error) {
        if (pgCode(error) === '23505') {
          throw new ConflictException({
            code: 'COST_CENTER_CODE_EXISTS',
            message:
              'This code is already used by a cost centre of the branch.',
          });
        }

        throw error;
      }

      await this.audit.record(trx, {
        entity: 'cost_center',
        entityId: created.id,
        eventType: 'cost_center_changed',
        branchId: branch.id,
        after: created,
        actorUserId,
      });

      return created;
    });
  }

  async list(
    query: ListCostCentersQueryDto,
    scope: DataScope,
  ): Promise<CostCenter[] | CostCenterNode[]> {
    const knex = this.databaseService.getConnection();
    const builder = knex('org_cost_centers')
      .withSchema(APP)
      .select<CostCenter[]>(COLUMNS);

    applyBranchScope(builder, 'branch_id', scope);

    if (query.branch_id) builder.where('branch_id', query.branch_id);

    if (query.status) builder.where('status', query.status);

    const rows = await builder.orderBy('level', 'asc').orderBy('code', 'asc');

    return query.tree === 'true' ? this.toTree(rows) : rows;
  }

  async get(id: string, scope: DataScope): Promise<CostCenter> {
    const row = await this.require(this.databaseService.getConnection(), id);

    if (!isBranchInScope(scope, row.branch_id)) {
      throw this.notFound();
    }

    return row;
  }

  async update(
    id: string,
    dto: UpdateCostCenterDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<CostCenter> {
    const before = await this.get(id, scope);
    const knex = this.databaseService.getConnection();
    const patch: Record<string, unknown> = {};

    if (dto.name_ar !== undefined) patch.name_ar = dto.name_ar.trim();

    if (dto.name_en !== undefined) patch.name_en = dto.name_en.trim() || null;

    if (dto.description !== undefined) {
      patch.description = dto.description.trim() || null;
    }

    if (dto.status !== undefined) patch.status = dto.status;

    if (Object.keys(patch).length === 0) {
      throw new UnprocessableEntityException({
        code: 'COST_CENTER_UPDATE_EMPTY',
        message: 'Send at least one field to change.',
      });
    }

    return knex.transaction(async (trx) => {
      if (dto.status === 'inactive' && before.status === 'active') {
        const activeChild = await trx('org_cost_centers')
          .withSchema(APP)
          .select('id')
          .where({ parent_cost_center_id: id, status: 'active' })
          .first<{ id: string }>();

        if (activeChild) {
          throw new ConflictException({
            code: 'COST_CENTER_HAS_ACTIVE_CHILDREN',
            message: 'Deactivate the child cost centres first.',
          });
        }
      }

      if (dto.status === 'active' && before.parent_cost_center_id) {
        const parent = await this.require(trx, before.parent_cost_center_id);

        if (parent.status !== 'active') {
          throw new UnprocessableEntityException({
            code: 'COST_CENTER_PARENT_INACTIVE',
            message: 'Activate the parent cost centre first.',
          });
        }
      }

      const [after] = await trx('org_cost_centers')
        .withSchema(APP)
        .where({ id })
        .update({ ...patch, updated_at: trx.fn.now() })
        .returning<CostCenter[]>(COLUMNS);

      await this.audit.record(trx, {
        entity: 'cost_center',
        entityId: id,
        eventType: 'cost_center_changed',
        branchId: before.branch_id,
        before,
        after,
        actorUserId,
      });

      return after;
    });
  }

  /* 409 (deactivate instead) when a child or any document points to it */
  async remove(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<{ deleted: true }> {
    const before = await this.get(id, scope);
    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      const deleted = await tryHardDelete(trx, 'org_cost_centers', id);

      if (!deleted) {
        throw new ConflictException({
          code: 'COST_CENTER_IN_USE',
          message:
            'This cost centre has children or posted transactions. Deactivate it instead (status = inactive).',
        });
      }

      await this.audit.record(trx, {
        entity: 'cost_center',
        entityId: id,
        eventType: 'cost_center_deleted',
        branchId: before.branch_id,
        before,
        actorUserId,
      });
    });

    return { deleted: true };
  }

  /*
   * For N7 / HRM / PUR: a new document may pick only an active cost centre
   * (of the given branch, when one is given). Inactive ones stay readable
   * in historical reports.
   */
  async assertSelectable(
    id: string,
    branchId?: string,
    db?: Db,
  ): Promise<CostCenter> {
    const row = await this.require(
      db ?? this.databaseService.getConnection(),
      id,
    );

    if (row.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'COST_CENTER_INACTIVE',
        message: 'This cost centre is inactive and cannot be chosen.',
        cost_center_id: id,
      });
    }

    if (branchId && row.branch_id !== branchId) {
      throw new UnprocessableEntityException({
        code: 'COST_CENTER_OTHER_BRANCH',
        message: 'This cost centre belongs to another branch.',
        cost_center_id: id,
      });
    }

    return row;
  }

  private toTree(rows: CostCenter[]): CostCenterNode[] {
    const nodes = new Map<string, CostCenterNode>(
      rows.map((row) => [row.id, { ...row, children: [] }]),
    );
    const roots: CostCenterNode[] = [];

    for (const node of nodes.values()) {
      const parent = node.parent_cost_center_id
        ? nodes.get(node.parent_cost_center_id)
        : undefined;

      if (parent) parent.children.push(node);
      else roots.push(node);
    }

    return roots;
  }

  private async require(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<CostCenter> {
    const row = await db('org_cost_centers')
      .withSchema(APP)
      .select<CostCenter[]>(COLUMNS)
      .where({ id })
      .first();

    if (!row) throw this.notFound();

    return row;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'COST_CENTER_NOT_FOUND',
      message: 'Cost centre was not found.',
    });
  }
}
