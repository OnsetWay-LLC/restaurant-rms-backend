import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../../auth/authenticated-user.types';
import { hasPermissionForBranch } from '../../../../auth/authorization/permission-check';
import { applyBranchScope } from '../../../../auth/authorization/data-scope';
import type { DataScope } from '../../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../../database/database.service';
import { FiscalService } from '../../../accounting/fiscal/fiscal.service';
import { OrgAuditService } from '../common/org-audit.service';
import { OrgNotifyService } from '../common/org-notify.service';
import {
  APP,
  addDays,
  assertIsoDay,
  dayOf,
  restaurantToday,
} from '../common/org.util';
import type {
  ClosePeriodBranchDto,
  ListPeriodClosuresQueryDto,
  ReopenPeriodBranchDto,
} from '../dto/org-ext.dto';
import { HierarchyService } from '../restructure/hierarchy.service';
import type { StructureNode } from '../restructure/hierarchy.service';
import { OrgSettingsService } from '../settings/org-settings.service';

export type ClosureStatus = 'open' | 'closed' | 'reopened';

export interface ClosureView {
  id: string;
  period_id: string;
  fiscal_year: number;
  period_number: number;
  start_date: string;
  end_date: string;
  period_status: 'open' | 'closed';
  branch_id: string;
  branch_code: string;
  branch_name: string;
  is_head_office: boolean;
  status: ClosureStatus;
  closed_at: Date | null;
  closed_by: string | null;
  close_note: string | null;
  pending_overridden: boolean;
  reopened_at: Date | null;
  reopened_by: string | null;
  reopen_reason: string | null;
  reopen_expected_close_date: string | null;
  reopen_count: number;
  window_no: number;
  /* overdue = reopened and the expected close date has passed */
  overdue: boolean;
}

export interface ClosureNode extends ClosureView {
  parent_branch_id: string | null;
  open_children: number;
  can_close: boolean;
  children: ClosureNode[];
}

export interface AdjustmentRow {
  id: string;
  window_no: number;
  window_from: Date;
  window_to: Date;
  entry_id: string;
  entry_number: string;
  entry_date: string;
  entry_type: string;
  description: string | null;
  total_amount: string;
  entry_created_by: string | null;
  entry_created_at: Date;
  recorded_at: Date;
}

export interface AdjustmentsReport {
  closure_id: string;
  branch_id: string;
  period_id: string;
  windows: {
    window_no: number;
    from: Date;
    to: Date;
    entries: AdjustmentRow[];
    total: string;
  }[];
  open_window_entries: AdjustmentRow[];
}

interface ClosureRow {
  id: string;
  period_id: string;
  branch_id: string;
  status: ClosureStatus;
  reopened_at: Date | null;
  window_no: number;
  reopen_count: number;
  fiscal_year: number;
  period_number: number;
  start_date: string;
  end_date: string;
  period_status: 'open' | 'closed';
  branch_code: string;
  branch_name: string;
  is_head_office: boolean;
}

/* the columns of ClosureView (dates as text) */
function viewColumns(db: Knex): (string | Knex.Raw)[] {
  return [
    'c.id',
    'c.period_id',
    'p.fiscal_year',
    'p.period_number',
    db.raw('p.start_date::text AS start_date'),
    db.raw('p.end_date::text AS end_date'),
    'p.status as period_status',
    'c.branch_id',
    'b.code as branch_code',
    'b.name as branch_name',
    'b.is_head_office',
    'c.status',
    'c.closed_at',
    'c.closed_by',
    'c.close_note',
    'c.pending_overridden',
    'c.reopened_at',
    'c.reopened_by',
    'c.reopen_reason',
    db.raw('c.reopen_expected_close_date::text AS reopen_expected_close_date'),
    'c.reopen_count',
    'c.window_no',
  ];
}

/*
 * Z2_FIN / FR-ORG-016 / FR-ORG-017 / BR-ORG-13 / BR-ORG-14 / BR-ORG-15 -
 * hierarchical accounting period close.
 *
 *  - the accounting period (acc_periods) is company-wide; every branch has
 *    its own closure row per period (org_period_closures). The head-office
 *    row is the GROUP level: it is the company period itself and is
 *    closed / reopened through FiscalService.
 *  - order: a branch closes only after every child in the hierarchy as of
 *    the period end; the group closes last. Reopening a child whose
 *    parent is closed needs cascade=true (the parents reopen first).
 *  - a closed branch accepts no postings (409 PERIOD_CLOSED).
 *  - a reopen needs org.period.reopen, a reason and an expected close date
 *    (not later than org_settings.period_reopen_max_days); the entries
 *    created during the window are listed as adjustments when the branch
 *    closes again (and live while the window is open).
 */
@Injectable()
export class PeriodClosureService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly hierarchy: HierarchyService,
    private readonly fiscal: FiscalService,
    private readonly audit: OrgAuditService,
    private readonly notify: OrgNotifyService,
    private readonly settings: OrgSettingsService,
  ) {}

  /* ------------------------------ reads ------------------------------ */

  async list(
    query: ListPeriodClosuresQueryDto,
    scope: DataScope,
  ): Promise<ClosureView[]> {
    const db = this.databaseService.getConnection();

    if (query.period_id) {
      await this.ensureRows(db, query.period_id);
    } else if (query.fiscal_year) {
      const periods = await db('acc_periods')
        .withSchema(APP)
        .where({ fiscal_year: query.fiscal_year })
        .select<{ id: string }[]>('id');

      for (const period of periods) await this.ensureRows(db, period.id);
    }

    const builder = db('org_period_closures as c')
      .withSchema(APP)
      .join('acc_periods as p', 'p.id', 'c.period_id')
      .join('branches as b', 'b.id', 'c.branch_id')
      .select<ClosureView[]>(viewColumns(db))
      .orderBy('p.fiscal_year', 'desc')
      .orderBy('p.period_number', 'desc')
      .orderBy('b.code', 'asc');

    applyBranchScope(builder, 'c.branch_id', scope);

    if (query.period_id) builder.where('c.period_id', query.period_id);

    if (query.fiscal_year) builder.where('p.fiscal_year', query.fiscal_year);

    if (query.branch_id) builder.where('c.branch_id', query.branch_id);

    if (query.status) builder.where('c.status', query.status);

    const today = await restaurantToday(db);

    return (await builder).map((row) => this.decorate(row, today));
  }

  async get(id: string, scope: DataScope): Promise<ClosureView> {
    const db = this.databaseService.getConnection();
    const row = await this.viewById(db, id);

    if (!row) throw this.notFound();

    this.assertInScope(scope, row.branch_id);

    return this.decorate(row, await restaurantToday(db));
  }

  /* the branch hierarchy as of the period end with each branch's closure state */
  async tree(periodId: string, scope: DataScope): Promise<ClosureNode[]> {
    const db = this.databaseService.getConnection();
    const period = await this.requirePeriod(db, periodId);

    await this.ensureRows(db, periodId);

    const rows = await db('org_period_closures as c')
      .withSchema(APP)
      .join('acc_periods as p', 'p.id', 'c.period_id')
      .join('branches as b', 'b.id', 'c.branch_id')
      .select<ClosureView[]>(viewColumns(db))
      .where('c.period_id', periodId);
    const today = await restaurantToday(db);
    const structure = await this.hierarchy.structureAsOf(period.end_date, db);
    const head = rows.find((row) => row.is_head_office);
    const parentOf = this.parentMap(structure, head?.branch_id ?? null);
    const byBranch = new Map(
      rows.map((row) => [row.branch_id, this.decorate(row, today)]),
    );
    const nodes = new Map<string, ClosureNode>();

    for (const [branchId, view] of byBranch) {
      nodes.set(branchId, {
        ...view,
        parent_branch_id: parentOf.get(branchId) ?? null,
        open_children: 0,
        can_close: false,
        children: [],
      });
    }

    const roots: ClosureNode[] = [];

    for (const node of nodes.values()) {
      const parent = node.parent_branch_id
        ? nodes.get(node.parent_branch_id)
        : undefined;

      if (parent) {
        parent.children.push(node);

        if (node.status !== 'closed') parent.open_children += 1;
      } else {
        roots.push(node);
      }
    }

    for (const node of nodes.values()) {
      node.can_close = node.status !== 'closed' && node.open_children === 0;
    }

    const visible = (node: ClosureNode): boolean =>
      scope.all_branches
        ? !scope.excluded_branch_ids.includes(node.branch_id)
        : scope.branch_ids.includes(node.branch_id);
    const prune = (list: ClosureNode[]): ClosureNode[] =>
      list.flatMap((node) => {
        const children = prune(node.children);

        return visible(node) || children.length > 0
          ? [{ ...node, children }]
          : [];
      });

    return prune(roots);
  }

  async adjustments(id: string, scope: DataScope): Promise<AdjustmentsReport> {
    const db = this.databaseService.getConnection();
    const closure = await this.viewById(db, id);

    if (!closure) throw this.notFound();

    this.assertInScope(scope, closure.branch_id);

    const rows = await db('org_period_adjustments')
      .withSchema(APP)
      .where({ closure_id: id })
      .select<AdjustmentRow[]>(
        'id',
        'window_no',
        'window_from',
        'window_to',
        'entry_id',
        'entry_number',
        db.raw('entry_date::text AS entry_date'),
        'entry_type',
        'description',
        db.raw('total_amount::text AS total_amount'),
        'entry_created_by',
        'entry_created_at',
        'recorded_at',
      )
      .orderBy('window_no', 'asc')
      .orderBy('entry_created_at', 'asc');
    const windows = new Map<number, AdjustmentRow[]>();

    for (const row of rows)
      windows.set(row.window_no, [...(windows.get(row.window_no) ?? []), row]);

    const open =
      closure.status === 'reopened' && closure.reopened_at
        ? await this.entriesSince(
            db,
            closure.branch_id,
            closure.period_id,
            closure.reopened_at,
            closure.window_no,
          )
        : [];

    return {
      closure_id: id,
      branch_id: closure.branch_id,
      period_id: closure.period_id,
      windows: [...windows.entries()].map(([windowNo, entries]) => ({
        window_no: windowNo,
        from: entries[0].window_from,
        to: entries[0].window_to,
        entries,
        total: entries
          .reduce((sum, entry) => sum + Number(entry.total_amount), 0)
          .toFixed(4),
      })),
      open_window_entries: open,
    };
  }

  /* ------------------------------ close ------------------------------ */

  async close(
    id: string,
    dto: ClosePeriodBranchDto,
    user: AuthenticatedUserContext,
  ): Promise<ClosureView> {
    const db = this.databaseService.getConnection();
    const current = await this.rowById(db, id);

    if (!current) throw this.notFound();

    this.assertPermission(user, 'org.period.close', current);

    if (current.status === 'closed') {
      throw new ConflictException({
        code: 'PERIOD_BRANCH_ALREADY_CLOSED',
        message: 'The period is already closed for this branch.',
        closure_id: id,
      });
    }

    const today = await restaurantToday(db);

    if (today <= current.end_date) {
      throw new UnprocessableEntityException({
        code: 'PERIOD_NOT_ENDED',
        message: 'A period can be closed only after its last day.',
        end_date: current.end_date,
      });
    }

    if (current.period_status === 'closed') {
      throw new ConflictException({
        code: 'PERIOD_ALREADY_CLOSED',
        message: 'The company period is already closed. Reopen it first.',
        period_id: current.period_id,
      });
    }

    await this.ensureRows(db, current.period_id);

    const tree = await this.tree(current.period_id, {
      all_branches: true,
      branch_ids: [],
      excluded_branch_ids: [],
    });
    const node = this.findNode(tree, current.branch_id);
    const openChildren = this.allDescendants(node).filter(
      (child) => child.status !== 'closed',
    );

    if (openChildren.length > 0) {
      throw new ConflictException({
        code: 'PERIOD_CHILDREN_NOT_CLOSED',
        message: 'Close the child branches first (BR-ORG-13).',
        children: openChildren.map((child) => ({
          branch_id: child.branch_id,
          code: child.branch_code,
          name: child.branch_name,
          status: child.status,
        })),
      });
    }

    let overridden = false;

    if (current.is_head_office) {
      /* the company period: FiscalService checks pending entries, branches and marks this row */
      await this.fiscal.closePeriod(current.period_id, user.claims.sub);
    } else {
      const pending = await this.pendingEntries(db, current);

      if (pending.length > 0) {
        if (!dto.override_pending) {
          throw new UnprocessableEntityException({
            code: 'PERIOD_HAS_PENDING_ENTRIES',
            message:
              'The branch has draft or pending-approval entries in this period. Post or reject them, or close with override_pending.',
            entries: pending.slice(0, 50),
            total: pending.length,
          });
        }

        overridden = true;
      }
    }

    await db.transaction(async (trx) => {
      const locked = await trx('org_period_closures')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .first<{ status: ClosureStatus }>('status');

      if (!locked) throw this.notFound();

      if (locked.status === 'closed' && !current.is_head_office) {
        throw new ConflictException({
          code: 'PERIOD_BRANCH_ALREADY_CLOSED',
          message: 'The period is already closed for this branch.',
          closure_id: id,
        });
      }

      /* the entries posted while the window was open are the adjustments */
      if (current.status === 'reopened' && current.reopened_at) {
        const entries = await this.entriesSince(
          trx,
          current.branch_id,
          current.period_id,
          current.reopened_at,
          current.window_no,
        );

        for (const entry of entries) {
          await trx('org_period_adjustments')
            .withSchema(APP)
            .insert({
              closure_id: id,
              period_id: current.period_id,
              branch_id: current.branch_id,
              window_no: current.window_no,
              window_from: current.reopened_at,
              window_to: trx.fn.now(),
              entry_id: entry.entry_id,
              entry_number: entry.entry_number,
              entry_date: entry.entry_date,
              entry_type: entry.entry_type,
              description: entry.description,
              total_amount: entry.total_amount,
              entry_created_by: entry.entry_created_by,
              entry_created_at: entry.entry_created_at,
            })
            .onConflict(['closure_id', 'window_no', 'entry_id'])
            .ignore();
        }
      }

      await trx('org_period_closures')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'closed',
          closed_at: trx.fn.now(),
          closed_by: user.claims.sub,
          close_note: dto.note?.trim() || null,
          pending_overridden: overridden,
        });

      await this.audit.record(trx, {
        entity: 'accounting_period',
        entityId: current.period_id,
        eventType: 'accounting_period_closed',
        branchId: current.branch_id,
        before: { status: current.status },
        after: { status: 'closed', pending_overridden: overridden },
        reason: dto.note?.trim() || null,
        actorUserId: user.claims.sub,
      });
    });

    await this.notify.send({
      type: 'org.period.branch_closed',
      params: {
        branch_name: current.branch_name,
        fiscal_year: current.fiscal_year,
        period_number: current.period_number,
        is_group: current.is_head_office,
      },
      entity: {
        kind: 'org_period_closure',
        id,
        label: `${current.branch_code} ${current.fiscal_year}-${String(current.period_number).padStart(2, '0')}`,
      },
      branchId: current.branch_id,
      actorUserId: user.claims.sub,
      permissionCodes: ['org.period.view'],
    });

    return this.get(id, {
      all_branches: true,
      branch_ids: [],
      excluded_branch_ids: [],
    });
  }

  /* ------------------------------ reopen ----------------------------- */

  async reopen(
    id: string,
    dto: ReopenPeriodBranchDto,
    user: AuthenticatedUserContext,
  ): Promise<ClosureView> {
    const db = this.databaseService.getConnection();
    const current = await this.rowById(db, id);

    if (!current) throw this.notFound();

    this.assertPermission(user, 'org.period.reopen', current);

    const reason = dto.reason.trim();

    if (reason.length === 0) {
      throw new UnprocessableEntityException({
        code: 'REOPEN_REASON_REQUIRED',
        message: 'A reason is required to reopen a period.',
      });
    }

    assertIsoDay(dto.expected_close_date, 'expected_close_date');

    const today = await restaurantToday(db);
    const settings = await this.settings.get(db);
    const latest = addDays(today, settings.period_reopen_max_days);

    if (dto.expected_close_date < today || dto.expected_close_date > latest) {
      throw new UnprocessableEntityException({
        code: 'REOPEN_DATE_INVALID',
        message: `The expected close date must be between ${today} and ${latest}.`,
        earliest: today,
        latest,
      });
    }

    if (current.status !== 'closed') {
      throw new ConflictException({
        code: 'PERIOD_NOT_CLOSED',
        message: 'The period is not closed for this branch.',
        closure_id: id,
      });
    }

    await this.ensureRows(db, current.period_id);

    const tree = await this.tree(current.period_id, {
      all_branches: true,
      branch_ids: [],
      excluded_branch_ids: [],
    });
    const ancestors = this.ancestorsOf(tree, current.branch_id);
    const closedAncestors = ancestors.filter(
      (node) => node.status === 'closed',
    );

    if (
      !current.is_head_office &&
      (closedAncestors.length > 0 || current.period_status === 'closed')
    ) {
      if (!dto.cascade) {
        throw new ConflictException({
          code: 'PERIOD_PARENT_CLOSED',
          message:
            'A parent level is closed. Reopen it first, or send cascade=true to reopen the parents too (BR-ORG-14).',
          parents: closedAncestors.map((node) => ({
            closure_id: node.id,
            branch_id: node.branch_id,
            code: node.branch_code,
            name: node.branch_name,
          })),
          period_status: current.period_status,
        });
      }

      for (const node of closedAncestors)
        this.assertPermission(user, 'org.period.reopen', node);
    }

    /* the company period first (it also marks the head-office row), then the parents top-down, then this branch */
    const chain = [...closedAncestors].reverse();

    if (current.period_status === 'closed') {
      await this.fiscal.reopenPeriod(
        current.period_id,
        { reason },
        user.claims.sub,
      );
    }

    for (const node of chain) {
      await this.markReopened(
        node.id,
        node.branch_id,
        current.period_id,
        user,
        reason,
        dto.expected_close_date,
        node.is_head_office,
      );
    }

    await this.markReopened(
      id,
      current.branch_id,
      current.period_id,
      user,
      reason,
      dto.expected_close_date,
      current.is_head_office,
    );

    await this.notify.send({
      type: 'org.period.reopened',
      params: {
        branch_name: current.branch_name,
        fiscal_year: current.fiscal_year,
        period_number: current.period_number,
        reason,
        expected_close_date: dto.expected_close_date,
        cascade: chain.length > 0,
      },
      entity: {
        kind: 'org_period_closure',
        id,
        label: `${current.branch_code} ${current.fiscal_year}-${String(current.period_number).padStart(2, '0')}`,
      },
      branchId: current.branch_id,
      actorUserId: user.claims.sub,
      permissionCodes: ['org.period.view', 'org.period.close'],
    });

    return this.get(id, {
      all_branches: true,
      branch_ids: [],
      excluded_branch_ids: [],
    });
  }

  /* ------------------------------ daily job -------------------------- */

  /* reopened windows past the expected close date: one reminder per day */
  async notifyOverdue(): Promise<number> {
    const db = this.databaseService.getConnection();
    const today = await restaurantToday(db);
    const rows = await db('org_period_closures as c')
      .withSchema(APP)
      .join('acc_periods as p', 'p.id', 'c.period_id')
      .join('branches as b', 'b.id', 'c.branch_id')
      .where('c.status', 'reopened')
      .whereRaw('c.reopen_expected_close_date < ?::date', [today])
      .select<
        {
          id: string;
          branch_id: string;
          branch_name: string;
          fiscal_year: number;
          period_number: number;
          due: string;
        }[]
      >(
        'c.id',
        'c.branch_id',
        'b.name as branch_name',
        'p.fiscal_year',
        'p.period_number',
        db.raw('c.reopen_expected_close_date::text AS due'),
      );

    for (const row of rows) {
      await this.notify.send({
        type: 'org.period.reopen_overdue',
        params: {
          branch_name: row.branch_name,
          fiscal_year: row.fiscal_year,
          period_number: row.period_number,
          expected_close_date: row.due,
        },
        entity: {
          kind: 'org_period_closure',
          id: row.id,
          label: row.branch_name,
        },
        branchId: row.branch_id,
        permissionCodes: ['org.period.close', 'org.period.reopen'],
        dedupeKey: `period_overdue:${row.id}:${today}`,
      });
    }

    return rows.length;
  }

  /* ------------------------------ helpers ---------------------------- */

  private async markReopened(
    id: string,
    branchId: string,
    periodId: string,
    user: AuthenticatedUserContext,
    reason: string,
    expected: string,
    alreadyCounted = false,
  ): Promise<void> {
    const db = this.databaseService.getConnection();

    await db.transaction(async (trx) => {
      const before = await trx('org_period_closures')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .first<{ status: ClosureStatus }>('status');
      const patch: Record<string, unknown> = {
        status: 'reopened',
        reopened_at: alreadyCounted
          ? trx.raw('COALESCE(reopened_at, now())')
          : trx.fn.now(),
        reopened_by: user.claims.sub,
        reopen_reason: reason,
        reopen_expected_close_date: expected,
      };

      if (!alreadyCounted) {
        patch.reopen_count = trx.raw('reopen_count + 1');
        patch.window_no = trx.raw('window_no + 1');
      }

      await trx('org_period_closures')
        .withSchema(APP)
        .where({ id })
        .update(patch);
      await this.audit.record(trx, {
        entity: 'accounting_period',
        entityId: periodId,
        eventType: 'accounting_period_reopened',
        branchId,
        before: { status: before?.status ?? null },
        after: { status: 'reopened', expected_close_date: expected },
        reason,
        actorUserId: user.claims.sub,
      });
    });
  }

  /* one closure row per active branch (and the head office) for the period */
  private async ensureRows(db: Knex, periodId: string): Promise<void> {
    await this.requirePeriod(db, periodId);
    await db.raw(
      `INSERT INTO ${APP}.org_period_closures (period_id, branch_id)
       SELECT ?, b.id FROM ${APP}.branches b WHERE b.archived_at IS NULL
       ON CONFLICT (period_id, branch_id) DO NOTHING`,
      [periodId],
    );
  }

  private async requirePeriod(
    db: Knex | Knex.Transaction,
    periodId: string,
  ): Promise<{ id: string; end_date: string; status: string }> {
    const period = await db('acc_periods')
      .withSchema(APP)
      .where({ id: periodId })
      .first<{ id: string; end_date: string | Date; status: string }>(
        'id',
        'end_date',
        'status',
      );

    if (!period) {
      throw new NotFoundException({
        code: 'PERIOD_NOT_FOUND',
        message: 'Accounting period was not found.',
      });
    }

    return {
      id: period.id,
      end_date: dayOf(period.end_date) ?? '',
      status: period.status,
    };
  }

  private async pendingEntries(
    db: Knex,
    row: ClosureRow,
  ): Promise<
    { id: string; entry_number: string; status: string; entry_date: string }[]
  > {
    return db('acc_journal_entries')
      .withSchema(APP)
      .select<
        {
          id: string;
          entry_number: string;
          status: string;
          entry_date: string;
        }[]
      >(
        'id',
        'entry_number',
        'status',
        db.raw('entry_date::text AS entry_date'),
      )
      .where({ book_branch_id: row.branch_id })
      .whereIn('status', ['draft', 'pending_approval'])
      .whereBetween('entry_date', [row.start_date, row.end_date])
      .orderBy('entry_number', 'asc');
  }

  private async entriesSince(
    db: Knex | Knex.Transaction,
    branchId: string,
    periodId: string,
    since: Date,
    windowNo: number,
  ): Promise<AdjustmentRow[]> {
    const result = await db.raw<{ rows: AdjustmentRow[] }>(
      `SELECT e.id AS id, ?::int AS window_no, ?::timestamptz AS window_from, now() AS window_to,
              e.id AS entry_id, e.entry_number, e.entry_date::text AS entry_date, e.entry_type,
              e.description, e.total_debit::text AS total_amount,
              e.created_by AS entry_created_by, e.created_at AS entry_created_at, now() AS recorded_at
         FROM ${APP}.acc_journal_entries e
        WHERE e.book_branch_id = ? AND e.period_id = ?
          AND e.status IN ('posted', 'reversed') AND e.created_at >= ?
        ORDER BY e.created_at ASC`,
      [windowNo, since, branchId, periodId, since],
    );

    return result.rows;
  }

  private parentMap(
    structure: StructureNode[],
    headId: string | null,
  ): Map<string, string | null> {
    const map = new Map<string, string | null>();

    for (const node of structure) {
      if (node.id === headId) map.set(node.id, null);
      else map.set(node.id, node.parent_branch_id ?? headId);
    }

    if (headId && !map.has(headId)) map.set(headId, null);

    return map;
  }

  private findNode(tree: ClosureNode[], branchId: string): ClosureNode {
    const stack = [...tree];

    while (stack.length > 0) {
      const node = stack.pop() as ClosureNode;

      if (node.branch_id === branchId) return node;

      stack.push(...node.children);
    }

    throw this.notFound();
  }

  private allDescendants(node: ClosureNode): ClosureNode[] {
    return node.children.flatMap((child) => [
      child,
      ...this.allDescendants(child),
    ]);
  }

  /* closest parent first */
  private ancestorsOf(tree: ClosureNode[], branchId: string): ClosureNode[] {
    const path: ClosureNode[] = [];
    const walk = (nodes: ClosureNode[], trail: ClosureNode[]): boolean => {
      for (const node of nodes) {
        if (node.branch_id === branchId) {
          path.push(...[...trail].reverse());

          return true;
        }

        if (walk(node.children, [...trail, node])) return true;
      }

      return false;
    };

    walk(tree, []);

    return path;
  }

  private decorate(row: ClosureView, today: string): ClosureView {
    return {
      ...row,
      overdue:
        row.status === 'reopened' &&
        row.reopen_expected_close_date !== null &&
        row.reopen_expected_close_date < today,
    };
  }

  private async viewById(
    db: Knex,
    id: string,
  ): Promise<ClosureView | undefined> {
    return db('org_period_closures as c')
      .withSchema(APP)
      .join('acc_periods as p', 'p.id', 'c.period_id')
      .join('branches as b', 'b.id', 'c.branch_id')
      .select<ClosureView[]>(viewColumns(db))
      .where('c.id', id)
      .first();
  }

  private async rowById(db: Knex, id: string): Promise<ClosureRow | undefined> {
    return db('org_period_closures as c')
      .withSchema(APP)
      .join('acc_periods as p', 'p.id', 'c.period_id')
      .join('branches as b', 'b.id', 'c.branch_id')
      .select<ClosureRow[]>(
        'c.id',
        'c.period_id',
        'c.branch_id',
        'c.status',
        'c.reopened_at',
        'c.window_no',
        'c.reopen_count',
        'p.fiscal_year',
        'p.period_number',
        db.raw('p.start_date::text AS start_date'),
        db.raw('p.end_date::text AS end_date'),
        'p.status as period_status',
        'b.code as branch_code',
        'b.name as branch_name',
        'b.is_head_office',
      )
      .where('c.id', id)
      .first();
  }

  /* the head office (group) level needs the permission restaurant-wide */
  private assertPermission(
    user: AuthenticatedUserContext,
    code: string,
    row: { branch_id: string; is_head_office: boolean },
  ): void {
    const branch = row.is_head_office ? null : row.branch_id;

    if (!hasPermissionForBranch(user.authorization.assignments, code, branch)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'PERMISSION_DENIED',
        message: `Permission '${code}' is required${row.is_head_office ? ' (restaurant-wide)' : ' for this branch'}.`,
        required_permission: code,
        branch_id: row.branch_id,
      });
    }
  }

  private assertInScope(scope: DataScope, branchId: string): void {
    const allowed = scope.all_branches
      ? !scope.excluded_branch_ids.includes(branchId)
      : scope.branch_ids.includes(branchId);

    if (!allowed) throw this.notFound();
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'PERIOD_CLOSURE_NOT_FOUND',
      message: 'Period closure was not found.',
    });
  }
}
