import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { first, many, S } from '../delivery.db';

import type {
  DecideDisputeDto,
  DisputeProgressDto,
  EscalateDto,
  ListDisputesQueryDto,
  OpenDisputeDto,
  ReconItemsQueryDto,
  ResolveItemDto,
} from './dto/ops.dto';
import { applyScope, d, fail, loadSettings, m4, pageOf } from './ops.common';
import type { Page, Trx } from './ops.common';

interface LineRow {
  id: string;
  line_no: number;
  line_type: string;
  external_order_id: string | null;
  gross_amount: string;
  commission_amount: string;
  commission_tax: string;
  promo_amount: string;
  fee_amount: string;
  net_amount: string;
  match_status: string;
}

interface OrderLite {
  id: string;
  status: string;
  items_total: string;
  commission_amount: string;
  commission_tax: string;
  promo_share: string;
  other_fee_share: string;
  expected_net_payout: string;
  settlement_status: string;
}

export interface ReconItemRow {
  id: string;
  provider_id: string;
  branch_id: string;
  statement_id: string | null;
  statement_line_id: string | null;
  platform_order_id: string | null;
  external_order_id: string | null;
  diff_type: string;
  expected_amount: string;
  actual_amount: string;
  diff_amount: string;
  status: string;
  escalation_level: number;
  [key: string]: unknown;
}

/* the difference taxonomy (FR-DLV-020) with the usual action for each */
export const DIFF_TAXONOMY: Record<
  string,
  { label: string; suggested: string }
> = {
  unknown_order: {
    label: 'Order on the statement but not in the system',
    suggested: 'enter the order manually or dispute',
  },
  missing_from_statement: {
    label: 'Delivered order missing from the statement',
    suggested: 'dispute with the platform',
  },
  amount_mismatch: {
    label: 'Order total differs',
    suggested: 'check prices; dispute',
  },
  commission_variance: {
    label: 'Commission differs from the contract',
    suggested: 'dispute; check the commission base',
  },
  promo_share_variance: {
    label: 'Promotion / fee share differs',
    suggested: 'check the fee policy and campaign',
  },
  tax_variance: {
    label: 'Tax on commission differs',
    suggested: 'check terms tax rate',
  },
  cancelled_but_charged: {
    label: 'Cancelled order charged',
    suggested: 'dispute',
  },
  duplicate_line: {
    label: 'Duplicate statement line',
    suggested: 'dismiss the duplicate',
  },
  unclassified_adjustment: {
    label: 'Adjustment / fee / refund line',
    suggested: 'classify it',
  },
  post_delivery_cancel: {
    label: 'Cancelled by the platform after delivery',
    suggested: 'dispute',
  },
  payout_difference: {
    label: 'Bank receipt differs from the cycle net',
    suggested: 'classify the residual',
  },
  net_unexplained: {
    label: 'Net differs without a component difference',
    suggested: 'investigate; dispute',
  },
};

const CLOSED_ITEM = ['accepted', 'written_off', 'corrected', 'dismissed'];

@Injectable()
export class DlvReconciliationService {
  constructor(private readonly databaseService: DatabaseService) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ run ----------------------------- */

  async run(statementId: string, scope: DataScope) {
    const st = await first<{
      id: string;
      provider_id: string;
      branch_id: string;
      cycle_id: string | null;
      period_from: string;
      period_to: string;
      voided_at: Date | null;
    }>(
      this.db
        .from(`${S}.dlv_statements`)
        .select(
          'id',
          'provider_id',
          'branch_id',
          'cycle_id',
          'period_from',
          'period_to',
          'voided_at',
        )
        .where({ id: statementId }),
    );

    if (!st || st.voided_at) {
      throw new NotFoundException({
        code: 'DLV_STATEMENT_NOT_FOUND',
        message: 'Statement was not found.',
      });
    }

    assertBranchInScope(scope, st.branch_id);
    await this.assertCycleOpen(st.cycle_id);

    const terms = await first<{ price_tolerance: string }>(
      this.db
        .from(`${S}.dlv_provider_terms`)
        .select('price_tolerance')
        .where({ provider_id: st.provider_id })
        .where('effective_from', '<=', st.period_to)
        .orderBy('effective_from', 'desc'),
    );
    const tol = d(terms?.price_tolerance ?? '0.01');

    await this.db.transaction(async (trx) => {
      // a re-run replaces only the items nobody has handled yet
      await trx('dlv_recon_items')
        .withSchema(S)
        .where({ statement_id: statementId, status: 'open' })
        .del();
      await trx('dlv_statement_lines')
        .withSchema(S)
        .where({ statement_id: statementId })
        .whereIn('match_status', ['pending', 'diff', 'matched'])
        .update({ match_status: 'pending', platform_order_id: null });

      const lines = await many<LineRow>(
        trx
          .from(`${S}.dlv_statement_lines`)
          .select('*')
          .where({ statement_id: statementId })
          .orderBy('line_no'),
      );
      const seen = new Set<string>();
      const touched = new Set<string>();

      for (const line of lines) {
        const handled = await first<{ id: string }>(
          trx
            .from(`${S}.dlv_recon_items`)
            .select('id')
            .where({ statement_line_id: line.id })
            .whereNot({ status: 'open' }),
        );

        if (handled) continue;

        const item = (
          type: string,
          expected: Decimal.Value,
          actual: Decimal.Value,
          orderId: string | null,
        ) => this.insertItem(trx, st, line, type, expected, actual, orderId);

        if (line.line_type === 'payout') {
          await this.setLine(trx, line.id, 'excluded', null);
          continue;
        }

        if (line.line_type !== 'order') {
          await item(
            'unclassified_adjustment',
            0,
            d(line.gross_amount).minus(line.net_amount),
            null,
          );
          await this.setLine(trx, line.id, 'diff', null);
          continue;
        }

        const ext = line.external_order_id ?? '';

        if (seen.has(ext)) {
          await item('duplicate_line', 0, line.net_amount, null);
          await this.setLine(trx, line.id, 'diff', null);
          continue;
        }

        seen.add(ext);

        const order = await first<OrderLite>(
          trx
            .from(`${S}.dlv_platform_orders`)
            .select(
              'id',
              'status',
              'items_total',
              'commission_amount',
              'commission_tax',
              'promo_share',
              'other_fee_share',
              'expected_net_payout',
              'settlement_status',
            )
            .where({ provider_id: st.provider_id, external_order_id: ext }),
        );

        if (!order) {
          await item('unknown_order', 0, line.net_amount, null);
          await this.setLine(trx, line.id, 'diff', null);
          continue;
        }

        touched.add(order.id);

        if (['cancelled', 'rejected', 'expired'].includes(order.status)) {
          await item('cancelled_but_charged', 0, line.net_amount, order.id);
          await this.setLine(trx, line.id, 'diff', order.id);
          continue;
        }

        // the order is expected: the other side of the three-way match
        let diffs = 0;
        const check = async (
          type: string,
          expected: Decimal,
          actual: Decimal,
        ) => {
          if (actual.minus(expected).abs().gt(tol)) {
            await item(type, expected, actual, order.id);
            diffs += 1;
          }
        };

        await check(
          'amount_mismatch',
          d(order.items_total),
          d(line.gross_amount),
        );
        await check(
          'commission_variance',
          d(order.commission_amount),
          d(line.commission_amount),
        );
        await check(
          'tax_variance',
          d(order.commission_tax),
          d(line.commission_tax),
        );
        await check(
          'promo_share_variance',
          d(order.promo_share).plus(order.other_fee_share),
          d(line.promo_amount).plus(line.fee_amount),
        );

        if (diffs === 0)
          await check(
            'net_unexplained',
            d(order.expected_net_payout),
            d(line.net_amount),
          );

        await this.setLine(
          trx,
          line.id,
          diffs === 0 ? 'matched' : 'diff',
          order.id,
        );
      }

      // delivered orders of the period that the statement never mentions
      const missing = await many<OrderLite & { external_order_id: string }>(
        trx
          .from(`${S}.dlv_platform_orders as o`)
          .select(
            'o.id',
            'o.status',
            'o.items_total',
            'o.commission_amount',
            'o.commission_tax',
            'o.promo_share',
            'o.other_fee_share',
            'o.expected_net_payout',
            'o.settlement_status',
            'o.external_order_id',
          )
          .where({
            'o.provider_id': st.provider_id,
            'o.branch_id': st.branch_id,
            'o.status': 'delivered',
          })
          .whereBetween('o.business_date', [st.period_from, st.period_to])
          .whereNotExists(
            trx
              .from(`${S}.dlv_statement_lines as l`)
              .join(`${S}.dlv_statements as s`, 's.id', 'l.statement_id')
              .select(trx.raw('1'))
              .whereRaw('l.external_order_id = o.external_order_id')
              .where('s.provider_id', st.provider_id)
              .whereNull('s.voided_at'),
          ),
      );

      for (const o of missing) {
        const exists = await first<{ id: string }>(
          trx.from(`${S}.dlv_recon_items`).select('id').where({
            platform_order_id: o.id,
            diff_type: 'missing_from_statement',
          }),
        );

        if (exists) continue;

        await trx('dlv_recon_items')
          .withSchema(S)
          .insert({
            provider_id: st.provider_id,
            branch_id: st.branch_id,
            statement_id: statementId,
            platform_order_id: o.id,
            external_order_id: o.external_order_id,
            diff_type: 'missing_from_statement',
            expected_amount: o.expected_net_payout,
            actual_amount: '0.0000',
            diff_amount: m4(d(o.expected_net_payout).negated()),
          });
      }

      const matchedOrders = await many<{ platform_order_id: string }>(
        trx
          .from(`${S}.dlv_statement_lines`)
          .select('platform_order_id')
          .where({ statement_id: statementId, match_status: 'matched' })
          .whereNotNull('platform_order_id'),
      );

      for (const m of matchedOrders) {
        await trx('dlv_platform_orders')
          .withSchema(S)
          .where({ id: m.platform_order_id })
          .update({ settlement_status: 'matched' });
      }

      void touched;
    });

    return this.summary(statementId);
  }

  private async insertItem(
    trx: Trx,
    st: { id: string; provider_id: string; branch_id: string },
    line: LineRow,
    type: string,
    expected: Decimal.Value,
    actual: Decimal.Value,
    orderId: string | null,
  ): Promise<void> {
    await trx('dlv_recon_items')
      .withSchema(S)
      .insert({
        provider_id: st.provider_id,
        branch_id: st.branch_id,
        statement_id: st.id,
        statement_line_id: line.id,
        platform_order_id: orderId,
        external_order_id: line.external_order_id,
        diff_type: type,
        expected_amount: m4(expected),
        actual_amount: m4(actual),
        diff_amount: m4(d(actual).minus(expected)),
      });
  }

  private async setLine(
    trx: Trx,
    id: string,
    status: string,
    orderId: string | null,
  ): Promise<void> {
    await trx('dlv_statement_lines')
      .withSchema(S)
      .where({ id })
      .update({ match_status: status, platform_order_id: orderId });
  }

  /* FR-DLV-021: match rate and open items */
  async summary(statementId: string) {
    const lines = await many<{ match_status: string; line_type: string }>(
      this.db
        .from(`${S}.dlv_statement_lines`)
        .select('match_status', 'line_type')
        .where({ statement_id: statementId }),
    );
    const orderLines = lines.filter((l) => l.line_type === 'order');
    const matched = orderLines.filter((l) =>
      ['matched', 'accepted', 'written_off'].includes(l.match_status),
    ).length;
    const items = await many<{
      diff_type: string;
      status: string;
      diff_amount: string;
    }>(
      this.db
        .from(`${S}.dlv_recon_items`)
        .select('diff_type', 'status', 'diff_amount')
        .where({ statement_id: statementId }),
    );
    const open = items.filter((i) => !CLOSED_ITEM.includes(i.status));
    const byType: Record<string, { count: number; amount: string }> = {};

    for (const i of open) {
      const cur = byType[i.diff_type] ?? { count: 0, amount: '0.0000' };

      byType[i.diff_type] = {
        count: cur.count + 1,
        amount: m4(d(cur.amount).plus(i.diff_amount)),
      };
    }

    const rate =
      orderLines.length === 0
        ? null
        : m4(new Decimal(matched).div(orderLines.length).mul(100));

    await this.db('dlv_statements')
      .withSchema(S)
      .where({ id: statementId })
      .update({
        match_rate: rate,
        status: open.length === 0 ? 'reconciled' : 'imported',
        reconciled_at: open.length === 0 ? new Date() : null,
      });

    return {
      statement_id: statementId,
      total_lines: lines.length,
      order_lines: orderLines.length,
      matched_lines: matched,
      match_rate_percent: rate,
      open_items: open.length,
      open_by_type: byType,
      taxonomy: DIFF_TAXONOMY,
    };
  }

  async providerSummary(providerId: string | undefined, scope: DataScope) {
    const base = this.db.from(`${S}.dlv_recon_items`);

    applyScope(base, scope, 'branch_id');
    if (providerId) void base.where({ provider_id: providerId });

    const rows = await many<{
      diff_type: string;
      status: string;
      diff_amount: string;
      created_at: Date;
    }>(base.select('diff_type', 'status', 'diff_amount', 'created_at'));
    const open = rows.filter((r) => !CLOSED_ITEM.includes(r.status));

    return {
      open_items: open.length,
      open_amount: m4(open.reduce((s, r) => s.plus(r.diff_amount), d(0))),
      oldest_open: open.length
        ? open
            .map((o) => o.created_at)
            .sort((a, b) => a.getTime() - b.getTime())[0]
        : null,
      by_type: Object.fromEntries(
        [...new Set(open.map((o) => o.diff_type))].map((t) => [
          t,
          open.filter((o) => o.diff_type === t).length,
        ]),
      ),
    };
  }

  /* ------------------------------ items ----------------------------- */

  async items(
    query: ReconItemsQueryDto,
    scope: DataScope,
  ): Promise<Page<ReconItemRow>> {
    const { page, limit, offset } = pageOf(query.page, query.limit);
    const base = this.db.from(`${S}.dlv_recon_items as i`);

    applyScope(base, scope, 'i.branch_id');
    if (query.provider_id) void base.where('i.provider_id', query.provider_id);
    if (query.statement_id)
      void base.where('i.statement_id', query.statement_id);
    if (query.status) void base.whereIn('i.status', query.status.split(','));
    if (query.diff_type)
      void base.whereIn('i.diff_type', query.diff_type.split(','));

    const total = await first<{ count: string }>(
      base.clone().count('i.id as count'),
    );
    const items = await many<ReconItemRow>(
      base
        .clone()
        .select('i.*')
        .orderBy('i.created_at', 'desc')
        .limit(limit)
        .offset(offset),
    );

    return { items, total: Number(total?.count ?? 0), page, limit };
  }

  private async loadItem(
    id: string,
    scope: DataScope,
    db: Knex | Trx = this.db,
  ): Promise<ReconItemRow> {
    const row = await first<ReconItemRow>(
      db.from(`${S}.dlv_recon_items`).select('*').where({ id }),
    );

    if (!row)
      throw new NotFoundException({
        code: 'DLV_RECON_ITEM_NOT_FOUND',
        message: 'Item was not found.',
      });

    assertBranchInScope(scope, row.branch_id);

    return row;
  }

  private async assertCycleOpen(cycleId: string | null): Promise<void> {
    if (!cycleId) return;

    const cycle = await first<{ status: string }>(
      this.db.from(`${S}.dlv_cycles`).select('status').where({ id: cycleId }),
    );

    if (cycle && ['posted', 'closed'].includes(cycle.status)) {
      throw new ConflictException({
        code: 'DLV_CYCLE_LOCKED_PERIOD',
        message: 'The settlement cycle is already posted; reverse it first.',
      });
    }
  }

  async escalate(
    id: string,
    dto: EscalateDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const item = await this.loadItem(id, scope);

    if (CLOSED_ITEM.includes(item.status))
      fail('DLV_ITEM_CLOSED', 'The item is already closed.');
    if (item.escalation_level >= 2)
      fail('DLV_ESCALATION_MAX', 'The item is already at the highest level.');

    await this.db('dlv_recon_items')
      .withSchema(S)
      .where({ id })
      .update({
        status: item.status === 'disputed' ? 'disputed' : 'escalated',
        escalation_level: item.escalation_level + 1,
        escalated_by: user.claims.sub,
        escalated_at: new Date(),
        resolution_note: dto.note,
      });

    return this.loadItem(id, scope);
  }

  /*
   * Manual handling. A resolution above the approval threshold does not
   * apply at once: it becomes an approval request that another user with
   * delivery.dispute.approve must sign.
   */
  async resolve(
    id: string,
    dto: ResolveItemDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const item = await this.loadItem(id, scope);

    if (CLOSED_ITEM.includes(item.status))
      fail('DLV_ITEM_CLOSED', 'The item is already closed.');

    await this.assertCycleOpenForItem(item);

    if (
      item.diff_type === 'unclassified_adjustment' &&
      dto.resolution === 'accept_platform' &&
      !dto.classification
    ) {
      fail(
        'DLV_CLASSIFICATION_REQUIRED',
        'Classify the adjustment (bank_transfer_fee, platform_fee, bonus ...).',
      );
    }

    const settings = await loadSettings(this.db);
    const big = d(item.diff_amount)
      .abs()
      .gt(settings.dispute_approval_threshold);

    if (big && ['accept_platform', 'write_off'].includes(dto.resolution)) {
      const [dispute] = await this.db('dlv_disputes')
        .withSchema(S)
        .insert({
          recon_item_id: id,
          provider_id: item.provider_id,
          amount: m4(d(item.diff_amount).abs()),
          kind: 'approval',
          pending_resolution: `${dto.resolution}:${dto.classification ?? ''}`,
          reason: dto.note,
          status: 'pending_approval',
          requires_approval: true,
          requested_by: user.claims.sub,
        })
        .returning<Record<string, unknown>[]>('*');

      await this.db('dlv_recon_items')
        .withSchema(S)
        .where({ id })
        .update({ status: 'escalated', resolution_note: dto.note });

      return {
        applied: false,
        approval_required: true,
        dispute,
        item: await this.loadItem(id, scope),
      };
    }

    await this.db.transaction(async (trx) => {
      await this.applyResolution(
        trx,
        item,
        dto.resolution,
        dto.classification ?? null,
        dto.note,
        user.claims.sub,
      );
    });

    return {
      applied: true,
      approval_required: false,
      item: await this.loadItem(id, scope),
    };
  }

  private async assertCycleOpenForItem(item: ReconItemRow): Promise<void> {
    if (!item.statement_id) return;

    const st = await first<{ cycle_id: string | null }>(
      this.db
        .from(`${S}.dlv_statements`)
        .select('cycle_id')
        .where({ id: item.statement_id }),
    );

    await this.assertCycleOpen(st?.cycle_id ?? null);
  }

  private async applyResolution(
    trx: Trx,
    item: ReconItemRow,
    resolution: string,
    classification: string | null,
    note: string,
    userId: string,
  ): Promise<void> {
    const itemStatus: Record<string, string> = {
      accept_platform: 'accepted',
      write_off: 'written_off',
      corrected: 'corrected',
      dismiss: 'dismissed',
    };
    const lineStatus: Record<string, string> = {
      accept_platform: 'accepted',
      write_off: 'written_off',
      corrected: 'matched',
      dismiss: 'excluded',
    };

    await trx('dlv_recon_items').withSchema(S).where({ id: item.id }).update({
      status: itemStatus[resolution],
      resolution,
      resolution_note: note,
      resolved_by: userId,
      resolved_at: new Date(),
    });

    if (item.statement_line_id) {
      // the line leaves "diff" only when none of its items is still open
      const stillOpen = await first<{ id: string }>(
        trx
          .from(`${S}.dlv_recon_items`)
          .select('id')
          .where({ statement_line_id: item.statement_line_id })
          .whereNotIn('status', CLOSED_ITEM),
      );

      if (!stillOpen) {
        await trx('dlv_statement_lines')
          .withSchema(S)
          .where({ id: item.statement_line_id })
          .update({
            match_status: lineStatus[resolution],
            ...(classification ? { classification } : {}),
          });
      }
    }
  }

  /* ------------------------------ disputes ----------------------------- */

  async openDispute(
    dto: OpenDisputeDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const item = await this.loadItem(dto.recon_item_id, scope);

    if (CLOSED_ITEM.includes(item.status))
      fail('DLV_ITEM_CLOSED', 'The item is already closed.');

    return this.db.transaction(async (trx) => {
      const [dispute] = await trx('dlv_disputes')
        .withSchema(S)
        .insert({
          recon_item_id: item.id,
          provider_id: item.provider_id,
          amount: m4(dto.amount ?? d(item.diff_amount).abs()),
          kind: 'platform',
          reason: dto.reason,
          requested_by: user.claims.sub,
        })
        .returning<Record<string, unknown>[]>('*');

      await trx('dlv_recon_items')
        .withSchema(S)
        .where({ id: item.id })
        .update({ status: 'disputed' });

      if (item.statement_line_id) {
        await trx('dlv_statement_lines')
          .withSchema(S)
          .where({ id: item.statement_line_id })
          .update({ match_status: 'disputed' });
      }

      return dispute;
    });
  }

  async progressDispute(
    id: string,
    dto: DisputeProgressDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const dispute = await this.loadDispute(id);
    const item = await this.loadItem(dispute.recon_item_id, scope);
    const flow: Record<string, string[]> = {
      open: ['submitted', 'cancelled'],
      approved: ['submitted', 'cancelled'],
      submitted: ['won', 'lost'],
    };

    if (
      dispute.kind !== 'platform' ||
      !(flow[dispute.status] ?? []).includes(dto.to)
    ) {
      fail(
        'DLV_DISPUTE_INVALID_STATE',
        `Cannot move a ${dispute.status} dispute to ${dto.to}.`,
        {
          current: dispute.status,
          allowed: flow[dispute.status] ?? [],
        },
      );
    }

    await this.db.transaction(async (trx) => {
      await trx('dlv_disputes')
        .withSchema(S)
        .where({ id })
        .update({
          status: dto.to,
          provider_ref: dto.provider_ref ?? dispute.provider_ref,
          outcome_amount:
            dto.outcome_amount === undefined ? null : m4(dto.outcome_amount),
          decision_note: dto.note ?? null,
          ...(['won', 'lost', 'cancelled'].includes(dto.to)
            ? { closed_at: new Date() }
            : {}),
        });

      if (dto.to === 'won') {
        // the platform will credit the amount on a later statement
        await this.applyResolution(
          trx,
          item,
          'corrected',
          null,
          `dispute won ${dto.provider_ref ?? ''}`.trim(),
          user.claims.sub,
        );
      }

      if (dto.to === 'cancelled') {
        await trx('dlv_recon_items')
          .withSchema(S)
          .where({ id: item.id })
          .update({ status: 'open' });
      }

      if (dto.to === 'lost') {
        await trx('dlv_recon_items')
          .withSchema(S)
          .where({ id: item.id })
          .update({ status: 'escalated' });
      }
    });

    return this.loadDispute(id);
  }

  /* second signature: another user approves or rejects the pending resolution */
  async decide(
    id: string,
    dto: DecideDisputeDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const dispute = await this.loadDispute(id);
    const item = await this.loadItem(dispute.recon_item_id, scope);

    if (dispute.status !== 'pending_approval') {
      fail('DLV_DISPUTE_INVALID_STATE', 'Nothing is waiting for approval.', {
        current: dispute.status,
      });
    }

    if (dispute.requested_by === user.claims.sub) {
      throw new ForbiddenException({
        code: 'DLV_SELF_APPROVAL',
        message: 'The person who asked cannot approve it.',
      });
    }

    await this.db.transaction(async (trx) => {
      await trx('dlv_disputes')
        .withSchema(S)
        .where({ id })
        .update({
          status: dto.decision === 'approve' ? 'approved' : 'rejected',
          approver_id: user.claims.sub,
          decided_at: new Date(),
          decision_note: dto.note ?? null,
          closed_at: new Date(),
        });

      if (dto.decision === 'approve') {
        const [resolution, classification] = (
          dispute.pending_resolution ?? 'accept_platform:'
        ).split(':');

        await this.applyResolution(
          trx,
          item,
          resolution,
          classification || null,
          dispute.reason,
          user.claims.sub,
        );
      } else {
        await trx('dlv_recon_items')
          .withSchema(S)
          .where({ id: item.id })
          .update({ status: 'open' });
      }
    });

    return this.loadDispute(id);
  }

  async disputes(
    query: ListDisputesQueryDto,
  ): Promise<Page<Record<string, unknown>>> {
    const { page, limit, offset } = pageOf(query.page, query.limit);
    const base = this.db.from(`${S}.dlv_disputes`);

    if (query.provider_id) void base.where({ provider_id: query.provider_id });
    if (query.status) void base.whereIn('status', query.status.split(','));

    const total = await first<{ count: string }>(
      base.clone().count('id as count'),
    );
    const items = await many<Record<string, unknown>>(
      base
        .clone()
        .select('*')
        .orderBy('created_at', 'desc')
        .limit(limit)
        .offset(offset),
    );

    return { items, total: Number(total?.count ?? 0), page, limit };
  }

  private async loadDispute(id: string) {
    const row = await first<{
      id: string;
      recon_item_id: string;
      kind: string;
      status: string;
      requested_by: string;
      reason: string;
      provider_ref: string | null;
      pending_resolution: string | null;
    }>(this.db.from(`${S}.dlv_disputes`).select('*').where({ id }));

    if (!row)
      throw new NotFoundException({
        code: 'DLV_DISPUTE_NOT_FOUND',
        message: 'Dispute was not found.',
      });

    return row;
  }
}
