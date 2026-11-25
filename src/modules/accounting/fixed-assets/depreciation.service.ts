import { Injectable, Logger } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { AuditLogService } from '../../system-tools/audit/audit-log.service';

import { CostCenterTagsService } from '../cost-centers/cost-center-tags.service';
import { FiscalService } from '../fiscal/fiscal.service';
import { PostingService } from '../journal-entries/posting.service';
import type { PostingLineInput } from '../journal-entries/journal-entries.types';
import { AccScopeService } from '../n7/n7-scope.service';
import { invalid, monthEnd, monthStart, pageOf } from '../n7/n7.common';
import type { PageResult } from '../n7/n7.common';
import type { TagLineInput } from '../cost-centers/cost-centers.types';

import type {
  ListRunsQueryDto,
  RunDepreciationDto,
} from './dto/fixed-assets.dto';
import { FixedAssetsRepository } from './fixed-assets.repository';
import type {
  DepreciationPreviewRow,
  DepreciationRunResult,
  DepreciationRunRow,
  DueScheduleRow,
  RunErrorRow,
} from './fixed-assets.types';

const SOURCE_MODULE = 'acc_fixed_assets';
const DEPRECIATE = 'acc.fixed_asset.depreciate';

interface BranchOutcome {
  entries: number;
  assets: number;
  total: Decimal;
}

/*
 * FR-ACC-023 / BR-ACC-12 - monthly depreciation.
 *
 * - One transaction per branch (book). All its due rows up to the
 *   requested month are posted (catch-up for months that were missed), one
 *   entry per (branch, month) or one per asset (setting detail_policy).
 * - Idempotent per (asset, period): only rows that are still `planned` are
 *   taken (FOR UPDATE SKIP LOCKED) and they are flipped to `posted` in the
 *   same transaction as the journal entry. A second run finds nothing.
 * - The accumulated depreciation of the asset is raised and an asset with
 *   no planned rows left becomes `fully_depreciated`.
 */
@Injectable()
export class DepreciationService {
  private readonly logger = new Logger(DepreciationService.name);

  constructor(
    private readonly repository: FixedAssetsRepository,
    private readonly posting: PostingService,
    private readonly tags: CostCenterTagsService,
    private readonly fiscalService: FiscalService,
    private readonly scope: AccScopeService,
    private readonly auditLog: AuditLogService,
  ) {}

  async listRuns(
    query: ListRunsQueryDto,
  ): Promise<PageResult<DepreciationRunRow>> {
    const paging = pageOf(query.page, query.limit);
    const items = await this.repository.listRuns(paging.limit, paging.offset);

    return {
      items,
      total: items.length,
      page: paging.page,
      limit: paging.limit,
    };
  }

  async getRun(id: string): Promise<
    DepreciationRunRow & {
      entries: Array<{
        journal_entry_id: string;
        amount: string;
        assets: string;
      }>;
    }
  > {
    const run = await this.repository.findRun(id);

    if (!run) {
      throw invalid('FA_RUN_NOT_FOUND', 'Depreciation run was not found.');
    }

    return { ...run, entries: await this.repository.runEntries(id) };
  }

  async run(
    dto: RunDepreciationDto,
    user: AuthenticatedUserContext | null,
    triggeredBy: 'manual' | 'job',
  ): Promise<DepreciationRunResult> {
    const month = monthStart(dto.period_month);
    const today = await this.fiscalService.today();

    if (monthEnd(month) > today) {
      throw invalid(
        'FA_PERIOD_NOT_ENDED',
        'Depreciation can only be posted for a month that has ended.',
        { period_month: dto.period_month },
      );
    }

    if (user) {
      if (dto.branch_id) {
        await this.scope.assertWrite(user, DEPRECIATE, dto.branch_id);
      } else if (!this.scope.isRestaurantWide(user, DEPRECIATE)) {
        throw invalid(
          'FA_BRANCH_REQUIRED',
          'Choose a branch, or use a restaurant-wide role.',
        );
      }
    }

    const branchId = dto.branch_id ?? null;

    if (dto.dry_run) {
      return this.preview(month, branchId);
    }

    const actor = user?.claims.sub ?? null;
    const run = await this.repository.insertRun({
      period_month: month,
      branch_id: branchId,
      triggered_by: triggeredBy,
      run_by: actor,
    });
    const settings = await this.repository.getSettings();
    const errors: RunErrorRow[] = [];
    const total = { entries: 0, assets: 0, amount: new Decimal(0) };
    let attempted = 0;

    for (const branch of await this.repository.dueBranches(month, branchId)) {
      attempted += 1;

      try {
        if (user) {
          await this.scope.assertWrite(user, DEPRECIATE, branch);
        }

        const outcome = await this.repository.transaction((trx) =>
          this.postBranch(
            trx,
            branch,
            month,
            run.id,
            settings.detail_policy,
            actor,
          ),
        );

        total.entries += outcome.entries;
        total.assets += outcome.assets;
        total.amount = total.amount.plus(outcome.total);
      } catch (error) {
        const body = (
          error as { response?: { code?: string; message?: string } }
        ).response;

        errors.push({
          branch_id: branch,
          code: body?.code ?? 'FA_RUN_FAILED',
          message:
            body?.message ??
            (error instanceof Error ? error.message : String(error)),
        });
        this.logger.warn(
          `Depreciation of branch ${branch} failed: ${errors[errors.length - 1]?.code ?? ''}`,
        );
      }
    }

    const status =
      errors.length === 0
        ? 'completed'
        : errors.length < attempted
          ? 'partial'
          : 'failed';
    const finished = await this.repository.finishRun(run.id, {
      status,
      assets_count: total.assets,
      entries_count: total.entries,
      total_amount: total.amount.toFixed(4),
      errors,
    });

    await this.auditLog.record({
      module: 'ACC',
      action: 'fixed_asset.depreciation_run',
      entityType: 'depreciation_run',
      entityId: run.id,
      actorUserId: actor,
      branchId,
      severity: errors.length > 0 ? 'warning' : 'info',
      source: user ? 'service' : 'system',
      details: {
        period_month: dto.period_month,
        status,
        errors: errors.length,
        total: total.amount.toFixed(4),
      },
    });

    return {
      run: finished,
      dry_run: false,
      period_month: dto.period_month,
      total_amount: total.amount.toFixed(4),
      assets_count: total.assets,
      preview: [],
    };
  }

  private async preview(
    month: string,
    branchId: string | null,
  ): Promise<DepreciationRunResult> {
    const rows = await this.repository.transaction(async (trx) => {
      const found: DueScheduleRow[] = [];

      for (const branch of await this.repository.dueBranches(month, branchId)) {
        found.push(...(await this.repository.findDue(trx, month, branch)));
      }

      return found;
    });
    const preview: DepreciationPreviewRow[] = rows.map((row) => ({
      asset_id: row.asset_id,
      asset_number: row.asset_number,
      name: row.name,
      branch_id: row.branch_id,
      amount: row.amount,
    }));
    const amount = rows.reduce(
      (sum, row) => sum.plus(row.amount),
      new Decimal(0),
    );

    return {
      run: null,
      dry_run: true,
      period_month: month.slice(0, 7),
      total_amount: amount.toFixed(4),
      assets_count: rows.length,
      preview,
    };
  }

  private async postBranch(
    trx: Knex.Transaction,
    branchId: string,
    month: string,
    runId: string,
    policy: 'per_branch' | 'per_asset',
    actor: string | null,
  ): Promise<BranchOutcome> {
    const due = await this.repository.findDue(trx, month, branchId);
    const outcome: BranchOutcome = {
      entries: 0,
      assets: 0,
      total: new Decimal(0),
    };

    if (due.length === 0) return outcome;

    /* group: (month) for per_branch, (schedule row) for per_asset */
    const groups = new Map<string, DueScheduleRow[]>();

    for (const row of due) {
      const key = policy === 'per_asset' ? row.schedule_id : row.period_month;

      groups.set(key, [...(groups.get(key) ?? []), row]);
    }

    for (const [key, rows] of groups) {
      const first = rows[0];

      if (!first) continue;

      const lines: PostingLineInput[] = [];
      const tagList: TagLineInput[] = [];
      const bucket = new Map<
        string,
        { row: DueScheduleRow; amount: Decimal }
      >();

      for (const row of rows) {
        const bucketKey = `${row.expense_account_id}|${row.accumulated_account_id}|${row.cost_center_id ?? ''}`;
        const existing = bucket.get(bucketKey);

        bucket.set(bucketKey, {
          row,
          amount: (existing?.amount ?? new Decimal(0)).plus(row.amount),
        });
      }

      for (const { row, amount } of bucket.values()) {
        if (amount.lte(0)) continue;

        lines.push({
          account_id: row.expense_account_id,
          branch_id: branchId,
          debit: amount.toFixed(4),
          description:
            policy === 'per_asset'
              ? `${row.asset_number} ${row.name}`
              : 'Monthly depreciation',
        });
        tagList.push({
          line_no: lines.length,
          cost_center_id: row.cost_center_id,
        });
        lines.push({
          account_id: row.accumulated_account_id,
          branch_id: branchId,
          credit: amount.toFixed(4),
          description:
            policy === 'per_asset'
              ? `${row.asset_number} ${row.name}`
              : 'Accumulated depreciation',
        });
      }

      if (lines.length === 0) {
        /* only zero-amount rows: close them without an entry */
        await this.repository.markPosted(
          trx,
          rows.map((row) => row.schedule_id),
          null,
          runId,
        );
        await this.repository.finishFullyDepreciated(trx, [
          ...new Set(rows.map((row) => row.asset_id)),
        ]);
        continue;
      }

      const periodMonth = first.period_month.slice(0, 10);
      const entry = await this.posting.postEntry(
        trx,
        {
          entry_date: monthEnd(periodMonth),
          entry_type: 'manual',
          description: `Depreciation ${periodMonth.slice(0, 7)}`,
          source_module: SOURCE_MODULE,
          source_event_id:
            policy === 'per_asset'
              ? `dep:${key}`
              : `dep:${branchId}:${periodMonth.slice(0, 7)}:${runId}`,
          amounts_in: 'branch_currency',
          lines,
        },
        actor,
      );

      const withCentre = tagList.filter((tag) => tag.cost_center_id !== null);

      if (withCentre.length > 0) {
        await this.tags.tagEntryLines(
          trx,
          entry.id,
          branchId,
          withCentre,
          actor,
          'asset',
        );
      }

      await this.repository.markPosted(
        trx,
        rows.map((row) => row.schedule_id),
        entry.id,
        runId,
      );

      for (const row of rows) {
        await this.repository.addAccumulated(trx, row.asset_id, row.amount);
        await this.repository.insertEvent(
          trx,
          row.asset_id,
          'depreciated',
          { period_month: periodMonth.slice(0, 7), amount: row.amount },
          actor,
          entry.id,
        );
        outcome.total = outcome.total.plus(row.amount);
      }

      await this.repository.finishFullyDepreciated(trx, [
        ...new Set(rows.map((row) => row.asset_id)),
      ]);

      outcome.entries += 1;
      outcome.assets += rows.length;
    }

    return outcome;
  }
}
