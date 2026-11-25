import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../../database/database.service';
import { OrgAuditService } from '../common/org-audit.service';
import {
  APP,
  assertIsoDay,
  requireActiveBranch,
  requireBranch,
  restaurantToday,
} from '../common/org.util';
import type { BranchLite, Db } from '../common/org.util';
import type {
  RestructureBranchDto,
  UpdateLinkingRulesDto,
} from '../dto/org-ext.dto';

import { HierarchyService } from './hierarchy.service';
import type { StructureNode } from './hierarchy.service';

export interface HierarchyHistory {
  id: string;
  branch_id: string;
  old_parent_branch_id: string | null;
  new_parent_branch_id: string;
  old_hierarchy_path: string;
  new_hierarchy_path: string | null;
  effective_date: string;
  status: 'scheduled' | 'applied' | 'cancelled';
  reason: string | null;
  requested_by: string | null;
  applied_at: Date | null;
  created_at: Date;
}

export interface LinkingRule {
  parent_contract_type: string;
  child_contract_type: string;
  is_allowed: boolean;
}

interface SubtreeRow {
  id: string;
  hierarchy_path: string;
  level_no: number;
}

const HISTORY_COLUMNS = [
  'id',
  'branch_id',
  'old_parent_branch_id',
  'new_parent_branch_id',
  'old_hierarchy_path',
  'new_hierarchy_path',
  'effective_date',
  'status',
  'reason',
  'requested_by',
  'applied_at',
  'created_at',
];

/*
 * FR-ORG-021 / BR-ORG-01 / BR-ORG-02 / BR-ORG-19 - moving a branch under
 * another parent from a date. Nothing changes in branches until the date
 * comes (the daily job, or immediately when the date is today); every
 * move is kept in org_branch_hierarchy_history.
 */
@Injectable()
export class RestructureService {
  private readonly logger = new Logger(RestructureService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly audit: OrgAuditService,
    private readonly hierarchy: HierarchyService,
  ) {}

  async schedule(
    branchId: string,
    dto: RestructureBranchDto,
    actorUserId: string,
  ): Promise<HierarchyHistory> {
    assertIsoDay(dto.effective_date, 'effective_date');

    const knex = this.databaseService.getConnection();
    const today = await restaurantToday(knex);

    if (dto.effective_date < today) {
      throw new UnprocessableEntityException({
        code: 'EFFECTIVE_DATE_IN_PAST',
        message: 'The effective date cannot be in the past.',
      });
    }

    const historyId = await knex.transaction(async (trx) => {
      const branch = await requireBranch(trx, branchId);

      if (branch.is_head_office) {
        throw new ConflictException({
          code: 'HEAD_OFFICE_CANNOT_BE_MOVED',
          message: 'The head office has no parent and cannot be moved.',
        });
      }

      const parent = requireActiveBranch(
        await requireBranch(trx, dto.new_parent_branch_id),
      );

      if (branch.parent_branch_id === parent.id) {
        throw new UnprocessableEntityException({
          code: 'PARENT_UNCHANGED',
          message: 'The branch is already under this parent.',
        });
      }

      this.assertNoCycle(branch, parent);
      await this.assertLinkAllowed(trx, parent, branch);

      const open = await trx('org_branch_hierarchy_history')
        .withSchema(APP)
        .select('id')
        .where({ branch_id: branchId, status: 'scheduled' })
        .first<{ id: string }>();

      if (open) {
        throw new ConflictException({
          code: 'RESTRUCTURE_ALREADY_SCHEDULED',
          message:
            'A restructure is already scheduled for this branch. Cancel it first.',
        });
      }

      const [row] = await trx('org_branch_hierarchy_history')
        .withSchema(APP)
        .insert({
          branch_id: branchId,
          old_parent_branch_id: branch.parent_branch_id,
          new_parent_branch_id: parent.id,
          old_hierarchy_path: branch.hierarchy_path,
          effective_date: dto.effective_date,
          reason: dto.reason?.trim() || null,
          requested_by: actorUserId,
        })
        .returning<{ id: string }[]>('id');

      await this.audit.record(trx, {
        entity: 'branch',
        entityId: branchId,
        eventType: 'branch_restructure_scheduled',
        branchId,
        before: { parent_branch_id: branch.parent_branch_id },
        after: {
          parent_branch_id: parent.id,
          effective_date: dto.effective_date,
        },
        reason: dto.reason?.trim() || null,
        actorUserId,
      });

      if (dto.effective_date <= today) {
        await this.applyInTransaction(trx, row.id, actorUserId);
      }

      return row.id;
    });

    return this.getHistory(historyId);
  }

  async cancel(
    branchId: string,
    historyId: string,
    actorUserId: string,
  ): Promise<HierarchyHistory> {
    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      const changed = await trx('org_branch_hierarchy_history')
        .withSchema(APP)
        .where({ id: historyId, branch_id: branchId, status: 'scheduled' })
        .update({ status: 'cancelled' });

      if (changed === 0) {
        throw new ConflictException({
          code: 'RESTRUCTURE_NOT_SCHEDULED',
          message: 'Only a scheduled restructure can be cancelled.',
        });
      }

      await this.audit.record(trx, {
        entity: 'branch',
        entityId: branchId,
        eventType: 'branch_restructure_cancelled',
        branchId,
        actorUserId,
      });
    });

    return this.getHistory(historyId);
  }

  async listHistory(branchId: string): Promise<HierarchyHistory[]> {
    const knex = this.databaseService.getConnection();

    await requireBranch(knex, branchId);

    return knex('org_branch_hierarchy_history')
      .withSchema(APP)
      .select<HierarchyHistory[]>(HISTORY_COLUMNS)
      .where({ branch_id: branchId })
      .orderBy('effective_date', 'desc')
      .orderBy('created_at', 'desc');
  }

  async getHistory(id: string): Promise<HierarchyHistory> {
    const row = await this.databaseService
      .getConnection()('org_branch_hierarchy_history')
      .withSchema(APP)
      .select<HierarchyHistory[]>(HISTORY_COLUMNS)
      .where({ id })
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'RESTRUCTURE_NOT_FOUND',
        message: 'Restructure record was not found.',
      });
    }

    return row;
  }

  async structure(asOf?: string): Promise<StructureNode[]> {
    const day =
      asOf ?? (await restaurantToday(this.databaseService.getConnection()));

    assertIsoDay(day, 'as_of');

    return this.hierarchy.structureAsOf(day);
  }

  /* daily job */
  async applyDue(): Promise<number> {
    const knex = this.databaseService.getConnection();
    const today = await restaurantToday(knex);
    const due = await knex('org_branch_hierarchy_history')
      .withSchema(APP)
      .select<{ id: string }[]>('id')
      .where({ status: 'scheduled' })
      .where('effective_date', '<=', today)
      .orderBy('effective_date', 'asc')
      .orderBy('created_at', 'asc');
    let applied = 0;

    for (const row of due) {
      try {
        await knex.transaction(async (trx) => {
          await this.applyInTransaction(trx, row.id, null);
        });

        applied += 1;
      } catch (error) {
        this.logger.error(
          `Restructure ${row.id} could not be applied: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    return applied;
  }

  /* ------------------------- contract linking rules ------------------- */

  listRules(): Promise<LinkingRule[]> {
    return this.databaseService
      .getConnection()('org_contract_linking_rules')
      .withSchema(APP)
      .select<LinkingRule[]>(
        'parent_contract_type',
        'child_contract_type',
        'is_allowed',
      )
      .orderBy('parent_contract_type', 'asc')
      .orderBy('child_contract_type', 'asc');
  }

  async updateRules(
    dto: UpdateLinkingRulesDto,
    actorUserId: string,
  ): Promise<LinkingRule[]> {
    const knex = this.databaseService.getConnection();

    await knex.transaction(async (trx) => {
      const before = await this.listRulesIn(trx);

      for (const rule of dto.rules) {
        await trx('org_contract_linking_rules')
          .withSchema(APP)
          .insert({
            parent_contract_type: rule.parent_contract_type,
            child_contract_type: rule.child_contract_type,
            is_allowed: rule.is_allowed,
            updated_by: actorUserId,
            updated_at: trx.fn.now(),
          })
          .onConflict(['parent_contract_type', 'child_contract_type'])
          .merge(['is_allowed', 'updated_by', 'updated_at']);
      }

      await this.audit.record(trx, {
        entity: 'linking_rules',
        eventType: 'contract_linking_rules_changed',
        before,
        after: dto.rules,
        actorUserId,
      });
    });

    return this.listRules();
  }

  /* ------------------------------- helpers ----------------------------- */

  private async applyInTransaction(
    trx: Knex.Transaction,
    historyId: string,
    actorUserId: string | null,
  ): Promise<void> {
    const history = await trx('org_branch_hierarchy_history')
      .withSchema(APP)
      .select<HierarchyHistory[]>(HISTORY_COLUMNS)
      .where({ id: historyId, status: 'scheduled' })
      .forUpdate()
      .first();

    if (!history) return;

    const branch = await requireBranch(trx, history.branch_id);
    const parent = requireActiveBranch(
      await requireBranch(trx, history.new_parent_branch_id),
    );

    if (branch.is_head_office) {
      throw new ConflictException({
        code: 'HEAD_OFFICE_CANNOT_BE_MOVED',
        message: 'The head office has no parent and cannot be moved.',
      });
    }

    this.assertNoCycle(branch, parent);
    await this.assertLinkAllowed(trx, parent, branch);

    const label = branch.hierarchy_path.split('.').pop() as string;
    const newPath = `${parent.hierarchy_path}.${label}`;
    const levelDelta = parent.level_no + 1 - branch.level_no;
    const subtree = await trx('branches')
      .withSchema(APP)
      .select<SubtreeRow[]>(
        'id',
        trx.raw('hierarchy_path::text AS hierarchy_path'),
        'level_no',
      )
      .whereRaw(`hierarchy_path::text = ? OR hierarchy_path::text LIKE ?`, [
        branch.hierarchy_path,
        `${branch.hierarchy_path}.%`,
      ]);

    for (const node of subtree) {
      const path = `${newPath}${node.hierarchy_path.slice(branch.hierarchy_path.length)}`;

      await trx('branches')
        .withSchema(APP)
        .where({ id: node.id })
        .update({
          hierarchy_path: trx.raw('?::public.ltree', [path]),
          level_no: node.level_no + levelDelta,
          ...(node.id === branch.id ? { parent_branch_id: parent.id } : {}),
          updated_at: trx.fn.now(),
        });
    }

    await trx('org_branch_hierarchy_history')
      .withSchema(APP)
      .where({ id: historyId })
      .update({
        status: 'applied',
        new_hierarchy_path: newPath,
        applied_at: trx.fn.now(),
      });

    await this.audit.record(trx, {
      entity: 'branch',
      entityId: branch.id,
      eventType: 'branch_restructure_applied',
      branchId: branch.id,
      before: {
        parent_branch_id: branch.parent_branch_id,
        hierarchy_path: branch.hierarchy_path,
      },
      after: { parent_branch_id: parent.id, hierarchy_path: newPath },
      actorUserId,
    });
  }

  /* the new parent may not be the branch itself or anything below it */
  private assertNoCycle(branch: BranchLite, parent: BranchLite): void {
    if (
      parent.id === branch.id ||
      parent.hierarchy_path === branch.hierarchy_path ||
      parent.hierarchy_path.startsWith(`${branch.hierarchy_path}.`)
    ) {
      throw new ConflictException({
        code: 'HIERARCHY_CYCLE',
        message:
          'A branch cannot be placed under itself or under its own descendant.',
        branch_id: branch.id,
        new_parent_branch_id: parent.id,
      });
    }
  }

  /* BR-ORG-02 - the contract type of the child under the type of the parent */
  private async assertLinkAllowed(
    db: Db,
    parent: BranchLite,
    child: BranchLite,
  ): Promise<void> {
    const rule = await db('org_contract_linking_rules')
      .withSchema(APP)
      .select<{ is_allowed: boolean }[]>('is_allowed')
      .where({
        parent_contract_type: parent.contract_type,
        child_contract_type: child.contract_type,
      })
      .first();
    const allowed =
      rule?.is_allowed ??
      !(
        child.contract_type === 'company_owned' &&
        parent.contract_type !== 'company_owned'
      );

    if (!allowed) {
      throw new UnprocessableEntityException({
        code: 'CONTRACT_LINK_NOT_ALLOWED',
        message: `A ${child.contract_type} branch may not sit under a ${parent.contract_type} branch (change the linking rule first).`,
        parent_contract_type: parent.contract_type,
        child_contract_type: child.contract_type,
      });
    }
  }

  private listRulesIn(db: Db): Promise<LinkingRule[]> {
    return db('org_contract_linking_rules')
      .withSchema(APP)
      .select<LinkingRule[]>(
        'parent_contract_type',
        'child_contract_type',
        'is_allowed',
      );
  }
}
