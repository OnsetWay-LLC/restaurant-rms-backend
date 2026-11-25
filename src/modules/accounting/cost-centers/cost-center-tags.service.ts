import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { AuditLogService } from '../../system-tools/audit/audit-log.service';

import { AccScopeService } from '../n7/n7-scope.service';

import { CostCentersRepository } from './cost-centers.repository';
import type { CostCenter, EntryTags, TagLineInput } from './cost-centers.types';
import type {
  ApplyDefaultsDto,
  TagEntryLinesDto,
} from './dto/cost-centers.dto';

const TAG = 'acc.cost_center.tag';
const MANAGE = 'acc.cost_center.manage';

/*
 * Tags journal lines with a cost centre and dimensions. Posted lines are
 * immutable, so the tags live in acc_line_dimensions (never an UPDATE on
 * acc_journal_lines). Every change keeps a history row.
 *
 * Exported for other modules: tagEntryLines (right after
 * PostingService.postEntry inside the same transaction) and
 * applyDefaultsToEntry.
 */
@Injectable()
export class CostCenterTagsService {
  constructor(
    private readonly repository: CostCentersRepository,
    private readonly scope: AccScopeService,
    private readonly auditLog: AuditLogService,
  ) {}

  /* a cost centre that exists, is active and fits the book (if it has a branch) */
  async assertUsable(
    costCenterId: string,
    bookBranchId: string | null,
    db?: Knex,
  ): Promise<CostCenter> {
    const centre = await this.repository.find(costCenterId, db);

    if (!centre) {
      throw new NotFoundException({
        code: 'COST_CENTER_NOT_FOUND',
        message: 'Cost centre was not found.',
      });
    }

    if (centre.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'COST_CENTER_INACTIVE',
        message:
          'The cost centre is inactive and cannot be used on new entries.',
      });
    }

    if (bookBranchId && centre.branch_id && centre.branch_id !== bookBranchId) {
      throw new UnprocessableEntityException({
        code: 'COST_CENTER_BRANCH_MISMATCH',
        message: 'The cost centre belongs to another branch.',
      });
    }

    return centre;
  }

  /*
   * Tags lines of an entry by line number. Used inside the caller's
   * transaction (after postEntry) and by the API below.
   */
  async tagEntryLines(
    trx: Knex.Transaction,
    entryId: string,
    bookBranchId: string | null,
    tags: TagLineInput[],
    userId: string | null,
    source: 'manual' | 'default' | 'asset' | 'api',
  ): Promise<number> {
    const lines = await this.repository.entryTags(entryId, trx);
    const byNo = new Map(lines.map((line) => [line.line_no, line]));
    let changed = 0;

    for (const tag of tags) {
      const line = byNo.get(tag.line_no);

      if (!line) {
        throw new UnprocessableEntityException({
          code: 'LINE_NOT_FOUND',
          message: 'The entry has no line with this number.',
          line_no: tag.line_no,
        });
      }

      const next = tag.cost_center_id ?? null;

      if (next) {
        await this.assertUsable(next, bookBranchId, trx);
      }

      await this.repository.upsertTag(trx, {
        line_id: line.line_id,
        entry_id: entryId,
        cost_center_id: next,
        dimension_1: tag.dimension_1 ?? line.dimension_1,
        dimension_2: tag.dimension_2 ?? line.dimension_2,
        project_code: tag.project_code ?? line.project_code,
        source,
        user_id: userId,
      });

      if (next !== line.cost_center_id) {
        await this.repository.insertTagLog(trx, {
          line_id: line.line_id,
          entry_id: entryId,
          old_cost_center_id: line.cost_center_id,
          new_cost_center_id: next,
          source,
          user_id: userId,
        });
        changed += 1;
      }
    }

    return changed;
  }

  /* default cost centre per account on the untagged lines of one entry */
  applyDefaultsToEntry(
    trx: Knex.Transaction,
    entryId: string,
    userId: string | null,
  ): Promise<number> {
    return this.repository.applyDefaults(trx, userId, { entryId });
  }

  /* ------------------------------- API calls ------------------------------ */

  async getTags(
    entryId: string,
    user: AuthenticatedUserContext,
  ): Promise<EntryTags> {
    const head = await this.repository.entryHead(entryId);

    if (!head) {
      throw new NotFoundException({
        code: 'ENTRY_NOT_FOUND',
        message: 'Journal entry was not found.',
      });
    }

    await this.scope.assertRead(
      user,
      'acc.cost_center.view',
      head.book_branch_id,
    );

    return {
      entry_id: head.id,
      entry_number: head.entry_number,
      entry_status: head.status,
      lines: await this.repository.entryTags(entryId),
    };
  }

  async setTags(
    dto: TagEntryLinesDto,
    user: AuthenticatedUserContext,
  ): Promise<EntryTags> {
    const head = await this.repository.entryHead(dto.entry_id);

    if (!head) {
      throw new NotFoundException({
        code: 'ENTRY_NOT_FOUND',
        message: 'Journal entry was not found.',
      });
    }

    await this.scope.assertWrite(user, TAG, head.book_branch_id);

    if (head.status === 'reversed') {
      throw new ConflictException({
        code: 'ENTRY_REVERSED',
        message: 'A reversed entry cannot be re-tagged.',
      });
    }

    if (head.period_status === 'closed') {
      throw new ConflictException({
        code: 'PERIOD_CLOSED',
        message: 'The period of this entry is closed.',
      });
    }

    const changed = await this.repository.transaction((trx) =>
      this.tagEntryLines(
        trx,
        dto.entry_id,
        head.book_branch_id,
        dto.tags.map((tag) => ({
          line_no: tag.line_no,
          cost_center_id: tag.cost_center_id ?? null,
          dimension_1: tag.dimension_1,
          dimension_2: tag.dimension_2,
          project_code: tag.project_code,
        })),
        user.claims.sub,
        'manual',
      ),
    );

    await this.auditLog.record({
      module: 'ACC',
      action: 'cost_center.tag_lines',
      entityType: 'journal_entry',
      entityId: head.id,
      actorUserId: user.claims.sub,
      branchId: head.book_branch_id,
      details: { lines: dto.tags.length, changed },
    });

    return this.getTags(dto.entry_id, user);
  }

  async applyDefaultsRange(
    dto: ApplyDefaultsDto,
    user: AuthenticatedUserContext,
  ): Promise<{ tagged_lines: number }> {
    if (!this.scope.isRestaurantWide(user, MANAGE)) {
      throw new UnprocessableEntityException({
        code: 'COST_CENTER_SCOPE',
        message: 'Applying defaults needs a restaurant-wide role.',
      });
    }

    if (dto.from > dto.to) {
      throw new UnprocessableEntityException({
        code: 'INVALID_RANGE',
        message: 'from must be before to.',
      });
    }

    const tagged = await this.repository.transaction((trx) =>
      this.repository.applyDefaults(trx, user.claims.sub, {
        from: dto.from,
        to: dto.to,
      }),
    );

    return { tagged_lines: tagged };
  }

  /* used by the daily job (no user) */
  async applyDefaultsRecent(days: number, today: string): Promise<number> {
    const start = new Date(`${today}T00:00:00Z`);

    start.setUTCDate(start.getUTCDate() - days);

    const from = start.toISOString().slice(0, 10);

    return this.repository.transaction((trx) =>
      this.repository.applyDefaults(trx, null, { from, to: today }),
    );
  }
}
