import { Injectable, NotFoundException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import { JournalEntriesService } from '../../accounting/journal-entries/journal-entries.service';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import type { PostingLineInput } from '../../accounting/journal-entries/journal-entries.types';
import { MappingsService as AccountMappingsService } from '../../accounting/mappings/mappings.service';
import type { MappingKey } from '../../accounting/accounting.constants';
import { first, many, S } from '../delivery.db';

import type {
  HandoverDto,
  IssueFloatDto,
  ListSettlementsQueryDto,
  SettleDriverDto,
} from './dto/ops.dto';
import {
  applyScope,
  businessToday,
  d,
  fail,
  loadSettings,
  m4,
  pageOf,
} from './ops.common';
import type { Page, Trx } from './ops.common';

export interface MovementRow {
  id: string;
  movement_type: string;
  amount: string;
  order_id: string | null;
  order_no: string | null;
  business_date: string;
  created_at: Date;
}

export interface SettlementRow {
  id: string;
  driver_id: string;
  branch_id: string;
  business_date: string;
  float_total: string;
  collected_total: string;
  expected_amount: string;
  handed_over: string;
  variance: string;
  variance_reason: string | null;
  approved_by: string | null;
  journal_entry_id: string | null;
  reversed_by: string | null;
  reverses_id: string | null;
  settled_by: string;
  created_at: Date;
}

@Injectable()
export class DlvDriverCashService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly posting: PostingService,
    private readonly mappings: AccountMappingsService,
    private readonly journals: JournalEntriesService,
  ) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  private async account(
    trx: Trx,
    key: MappingKey,
    branchId: string,
  ): Promise<string> {
    return this.mappings.resolveAccountId(key, branchId, trx);
  }

  async issueFloat(
    dto: IssueFloatDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, dto.branch_id);
    await this.requireShift(this.db, dto.driver_id, dto.branch_id);

    await this.db('dlv_driver_cash_movements')
      .withSchema(S)
      .insert({
        driver_id: dto.driver_id,
        branch_id: dto.branch_id,
        movement_type: 'float_out',
        amount: m4(dto.amount),
        business_date: await businessToday(this.db),
        note: dto.note ?? null,
        created_by: user.claims.sub,
      });

    return this.position(dto.driver_id, dto.branch_id, scope);
  }

  /* cash the driver hands in before the end of the shift */
  async handover(
    dto: HandoverDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    assertBranchInScope(scope, dto.branch_id);

    const pos = await this.position(dto.driver_id, dto.branch_id, scope);

    if (d(dto.amount).gt(pos.expected_amount)) {
      fail(
        'DLV_HANDOVER_EXCEEDS_CUSTODY',
        'The amount is more than the cash the driver holds.',
        {
          expected_amount: pos.expected_amount,
        },
      );
    }

    await this.db('dlv_driver_cash_movements')
      .withSchema(S)
      .insert({
        driver_id: dto.driver_id,
        branch_id: dto.branch_id,
        movement_type: 'returned_cash',
        amount: m4(dto.amount),
        business_date: await businessToday(this.db),
        note: dto.note ?? null,
        created_by: user.claims.sub,
      });

    return this.position(dto.driver_id, dto.branch_id, scope);
  }

  private async requireShift(
    db: Knex | Trx,
    driverId: string,
    branchId: string,
  ): Promise<void> {
    const shift = await first<{ id: string }>(
      db
        .from(`${S}.dlv_driver_shifts`)
        .select('id')
        .where({ driver_id: driverId, branch_id: branchId, status: 'open' }),
    );

    if (!shift)
      fail('DLV_NO_OPEN_SHIFT', 'The driver has no open shift at this branch.');
  }

  async position(driverId: string, branchId: string, scope: DataScope) {
    assertBranchInScope(scope, branchId);

    const lines = await many<MovementRow>(
      this.db
        .from(`${S}.dlv_driver_cash_movements as m`)
        .leftJoin(`${S}.dlv_orders as o`, 'o.id', 'm.order_id')
        .select(
          'm.id',
          'm.movement_type',
          'm.amount',
          'm.order_id',
          'o.order_no',
          'm.business_date',
          'm.created_at',
        )
        .where({ 'm.driver_id': driverId, 'm.branch_id': branchId })
        .whereNull('m.settlement_id')
        .orderBy('m.created_at', 'asc'),
    );

    return {
      driver_id: driverId,
      branch_id: branchId,
      ...this.totals(lines),
      lines,
    };
  }

  private totals(lines: { movement_type: string; amount: string }[]) {
    let floatTotal = d(0);
    let collected = d(0);
    let returned = d(0);

    for (const l of lines) {
      if (l.movement_type === 'float_out')
        floatTotal = floatTotal.plus(l.amount);
      else if (l.movement_type === 'collected')
        collected = collected.plus(l.amount);
      else returned = returned.plus(l.amount);
    }

    return {
      float_total: m4(floatTotal),
      collected_total: m4(collected),
      returned_total: m4(returned),
      expected_amount: m4(floatTotal.plus(collected).minus(returned)),
    };
  }

  /* FR-DLV-008 end-of-shift settlement with its journal entry */
  async settle(
    dto: SettleDriverDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    idempotencyKey?: string,
  ) {
    assertBranchInScope(scope, dto.branch_id);

    const key = idempotencyKey?.trim() || null;

    if (key) {
      const existing = await first<SettlementRow>(
        this.db
          .from(`${S}.dlv_driver_settlements`)
          .select('*')
          .where({ idempotency_key: key }),
      );

      if (existing) return this.getSettlement(existing.id, scope);
    }

    const settings = await loadSettings(this.db);
    const id = await this.db.transaction(async (trx) => {
      await trx.raw('SELECT id FROM app.dlv_drivers WHERE id = ? FOR UPDATE', [
        dto.driver_id,
      ]);

      const lines = await many<{
        id: string;
        movement_type: string;
        amount: string;
      }>(
        trx
          .from(`${S}.dlv_driver_cash_movements`)
          .select('id', 'movement_type', 'amount')
          .where({ driver_id: dto.driver_id, branch_id: dto.branch_id })
          .whereNull('settlement_id'),
      );

      if (lines.length === 0) {
        fail('DLV_NOTHING_TO_SETTLE', 'The driver has no open cash movements.');
      }

      const t = this.totals(lines);
      const handed = d(dto.handed_over);
      const expected = d(t.expected_amount);
      const variance = handed.minus(expected);
      let approvedBy: string | null = null;

      if (variance.abs().gt(settings.cash_tolerance)) {
        const approver = hasPermissionForBranch(
          user.authorization.assignments,
          'delivery.settlement.approve_variance',
          dto.branch_id,
        );

        if (!approver || !dto.variance_reason) {
          fail(
            'DLV_VARIANCE_EXCEEDS_TOLERANCE',
            'The variance is above the tolerance; it needs a reason and delivery.settlement.approve_variance.',
            { variance: m4(variance), tolerance: settings.cash_tolerance },
          );
        }

        approvedBy = user.claims.sub;
      }

      const today = await businessToday(trx);
      const [row] = await trx('dlv_driver_settlements')
        .withSchema(S)
        .insert({
          driver_id: dto.driver_id,
          branch_id: dto.branch_id,
          business_date: today,
          float_total: t.float_total,
          collected_total: t.collected_total,
          expected_amount: t.expected_amount,
          handed_over: m4(handed),
          variance: m4(variance),
          variance_reason: dto.variance_reason ?? null,
          approved_by: approvedBy,
          idempotency_key: key,
          settled_by: user.claims.sub,
          note: dto.note ?? null,
        })
        .returning<{ id: string }[]>('id');

      await trx('dlv_driver_cash_movements')
        .withSchema(S)
        .whereIn(
          'id',
          lines.map((l) => l.id),
        )
        .update({ settlement_id: row.id });

      const entryId = await this.postJournal(
        trx,
        row.id,
        dto.branch_id,
        today,
        t,
        handed,
        lines,
        user.claims.sub,
      );

      if (entryId) {
        await trx('dlv_driver_settlements')
          .withSchema(S)
          .where({ id: row.id })
          .update({ journal_entry_id: entryId });
      }

      return row.id;
    });

    return this.getSettlement(id, scope);
  }

  /*
   * Dr cash drawer (cash brought back beyond the float), Cr COD receivable
   * (collected), the difference to cash short / cash over.
   */
  private async postJournal(
    trx: Trx,
    settlementId: string,
    branchId: string,
    date: string,
    t: { float_total: string; collected_total: string },
    handed: Decimal,
    lines: { movement_type: string; amount: string }[],
    userId: string,
  ): Promise<string | null> {
    const returned = lines
      .filter((l) => l.movement_type === 'returned_cash')
      .reduce((s, l) => s.plus(l.amount), d(0));
    const net = handed.plus(returned).minus(t.float_total);
    const collected = d(t.collected_total);
    const diff = net.minus(collected);
    const out: PostingLineInput[] = [];
    const push = (
      account_id: string,
      amount: Decimal,
      side: 'debit' | 'credit',
      description: string,
    ) => {
      if (amount.isZero()) return;
      out.push(
        side === 'debit'
          ? {
              account_id,
              branch_id: branchId,
              debit: m4(amount.abs()),
              description,
            }
          : {
              account_id,
              branch_id: branchId,
              credit: m4(amount.abs()),
              description,
            },
      );
    };

    if (net.isZero() && collected.isZero() && diff.isZero()) return null;

    const drawer = await this.account(trx, 'cash_drawer', branchId);

    push(
      drawer,
      net.abs(),
      net.gte(0) ? 'debit' : 'credit',
      'Driver cash settlement',
    );
    push(
      await this.account(trx, 'accounts_receivable', branchId),
      collected,
      'credit',
      'COD collected by driver',
    );

    if (diff.lt(0))
      push(
        await this.account(trx, 'cash_short', branchId),
        diff.abs(),
        'debit',
        'Driver cash shortage',
      );
    if (diff.gt(0))
      push(
        await this.account(trx, 'cash_over', branchId),
        diff,
        'credit',
        'Driver cash overage',
      );

    const entry = await this.posting.postEntry(
      trx,
      {
        entry_date: date,
        entry_type: 'receipt',
        description: `Driver settlement ${settlementId}`,
        source_module: 'dlv_driver_settlement',
        source_event_id: settlementId,
        amounts_in: 'branch_currency',
        lines: out,
      },
      userId,
    );

    return entry.id;
  }

  /* BR: a confirmed settlement is never edited; the correction is a reversal */
  async reverse(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const original = await this.getSettlement(id, scope);

    if (original.reversed_by || original.reverses_id) {
      fail(
        'DLV_SETTLEMENT_IMMUTABLE',
        'This settlement was already reversed or is itself a reversal.',
      );
    }

    if (original.journal_entry_id) {
      await this.journals.reverseEntry(
        original.journal_entry_id,
        { reason },
        user,
      );
    }

    const newId = await this.db.transaction(async (trx) => {
      const [row] = await trx('dlv_driver_settlements')
        .withSchema(S)
        .insert({
          driver_id: original.driver_id,
          branch_id: original.branch_id,
          business_date: await businessToday(trx),
          float_total: original.float_total,
          collected_total: original.collected_total,
          expected_amount: original.expected_amount,
          handed_over: original.handed_over,
          variance: original.variance,
          variance_reason: `REVERSAL: ${reason}`,
          reverses_id: id,
          settled_by: user.claims.sub,
        })
        .returning<{ id: string }[]>('id');

      await trx('dlv_driver_settlements')
        .withSchema(S)
        .where({ id })
        .update({ reversed_by: user.claims.sub });
      // the movements become open again so the cash can be settled correctly
      await trx('dlv_driver_cash_movements')
        .withSchema(S)
        .where({ settlement_id: id })
        .update({ settlement_id: null });

      return row.id;
    });

    return this.getSettlement(newId, scope);
  }

  async getSettlement(id: string, scope: DataScope) {
    const row = await first<SettlementRow>(
      this.db.from(`${S}.dlv_driver_settlements`).select('*').where({ id }),
    );

    if (!row) {
      throw new NotFoundException({
        code: 'DLV_SETTLEMENT_NOT_FOUND',
        message: 'Settlement was not found.',
      });
    }

    assertBranchInScope(scope, row.branch_id);

    return {
      ...row,
      lines: await many<MovementRow>(
        this.db
          .from(`${S}.dlv_driver_cash_movements as m`)
          .leftJoin(`${S}.dlv_orders as o`, 'o.id', 'm.order_id')
          .select(
            'm.id',
            'm.movement_type',
            'm.amount',
            'm.order_id',
            'o.order_no',
            'm.business_date',
            'm.created_at',
          )
          .where('m.settlement_id', id)
          .orderBy('m.created_at'),
      ),
    };
  }

  async list(
    query: ListSettlementsQueryDto,
    scope: DataScope,
  ): Promise<Page<SettlementRow>> {
    const { page, limit, offset } = pageOf(query.page, query.limit);
    const base = this.db.from(`${S}.dlv_driver_settlements as s`);

    applyScope(base, scope, 's.branch_id');
    if (query.driver_id) void base.where('s.driver_id', query.driver_id);
    if (query.branch_id) void base.where('s.branch_id', query.branch_id);
    if (query.from) void base.where('s.business_date', '>=', query.from);
    if (query.to) void base.where('s.business_date', '<=', query.to);

    const total = await first<{ count: string }>(
      base.clone().count('s.id as count'),
    );
    const items = await many<SettlementRow>(
      base
        .clone()
        .select('s.*')
        .orderBy('s.created_at', 'desc')
        .limit(limit)
        .offset(offset),
    );

    return { items, total: Number(total?.count ?? 0), page, limit };
  }
}
