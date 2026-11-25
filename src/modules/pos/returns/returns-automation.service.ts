import { Injectable, Logger } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { StockMovementsService } from '../../inventory/stock-movements/stock-movements.service';
import { OrderEventsService } from '../orders/order-events.service';
import type { OrderLineRow, OrderRow, RefundRow } from '../orders/orders.types';
import { PostSendHooksService } from '../orders/post-send-hooks.service';
import { expectedAmount } from '../sessions/ses-common';

import { ReturnSettingsService } from './returns-settings.service';
import type {
  RefundEffectsRow,
  RefundEffectsView,
  RefundLineEffectRow,
  ReturnDisposition,
  ReturnDtoLike,
  ReturnRequestInput,
  ReturnSettingsView,
  StockReturnRow,
  StockStatus,
} from './returns.types';

const APP = 'app';
const EPSILON = new Decimal('0.0001');

interface RefundLineJoin {
  order_line_id: string;
  quantity: string;
  item_id: string;
  name: string;
  line_quantity: string;
}

interface LinkRow {
  id: string;
  line_id: string;
  movement_id: string;
  inventory_item_id: string;
  warehouse_id: string;
}

interface MovementRow {
  id: string;
  qty_signed: string;
  batch_id: string | null;
  location_id: string | null;
}

interface Decision {
  disposition: ReturnDisposition;
  source: 'explicit' | 'request' | 'reason' | 'default' | 'amount';
}

interface RestockResult {
  cost: Decimal;
  moved: number;
  note: string | null;
}

/*
 * RET - what happens after a POS refund is posted (the money and the
 * accounting reversal are RefundsService's job, unchanged):
 *   - restock: the ingredients the sale issued go back to the same warehouse /
 *     batch / shelf (an exact reversal of the sale movement when the whole line
 *     comes back, a plain positive adjustment of the returned share otherwise)
 *   - waste: the stock stays issued and the cost goes to pos_waste_log
 *   - none: no stock effect (amount-only returns, or the branch says so)
 *   - the cash drawer: the expected cash of the session already subtracts cash
 *     refunds (ses-common expectedAmount); here a snapshot is stored for the report
 * Idempotent: ret_refund_effects has ONE row per refund, claimed with
 * insert-or-skip, so a retry, a double click and the safety-net job never post
 * the stock twice. Never throws to its caller (a refund must not fail because
 * the stock side did): a failure is stored as stock_status = failed and can be
 * retried.
 */
@Injectable()
export class ReturnsAutomationService {
  private readonly logger = new Logger(ReturnsAutomationService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly stock: StockMovementsService,
    private readonly hooks: PostSendHooksService,
    private readonly events: OrderEventsService,
    private readonly settings: ReturnSettingsService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ---------- entry points ---------- */

  /* called by RefundsService.create after the refund committed */
  async afterRefundDto(
    refundId: string,
    dto: ReturnDtoLike & { amount?: number },
    userId: string,
  ): Promise<RefundEffectsView | null> {
    const lineDispositions: Record<string, ReturnDisposition> = {};

    for (const line of dto.lines ?? []) {
      if (line.disposition) lineDispositions[line.line_id] = line.disposition;
    }

    return this.afterRefund(
      refundId,
      {
        mode: dto.lines ? 'lines' : 'amount',
        line_dispositions: lineDispositions,
        default_disposition: dto.default_disposition ?? null,
      },
      userId,
    );
  }

  async afterRefund(
    refundId: string,
    input: ReturnRequestInput,
    userId: string,
  ): Promise<RefundEffectsView | null> {
    try {
      const refund = await this.refundRow(refundId);

      if (!refund) return null;

      const claimed = await this.claim(refund, input);

      if (claimed) await this.execute(refund, input, userId);

      return await this.view(refundId);
    } catch (error) {
      this.logger.error(
        `Return effects of refund ${refundId} failed: ${String(error)}`,
      );

      return null;
    }
  }

  /* manual / job retry of a failed (or abandoned) stock return */
  async retry(refundId: string, userId: string): Promise<RefundEffectsView> {
    const refund = await this.refundRow(refundId);

    if (!refund) return { effects: null, lines: [], stock_returns: [] };

    const moved = await this.db()('ret_refund_effects')
      .withSchema(APP)
      .where({ refund_id: refundId })
      .andWhere((w) => {
        void w.where('stock_status', 'failed').orWhere((p) => {
          void p
            .where('stock_status', 'processing')
            .whereRaw(`created_at < now() - interval '5 minutes'`);
        });
      })
      .update({
        stock_status: 'processing',
        stock_error: null,
        attempts: this.db().raw('attempts + 1'),
      });

    if (moved > 0) {
      const effects = await this.effectsRow(refundId);

      await this.execute(
        refund,
        effects?.request ?? (await this.inferInput(refundId)),
        userId,
      );
    }

    return this.view(refundId);
  }

  /* the safety net: refunds nobody processed (crash after commit) and failures to retry */
  async sweep(): Promise<number> {
    let count = 0;
    const missing = await this.db()('pos_refunds as r')
      .withSchema(APP)
      .leftJoin('ret_refund_effects as e', 'e.refund_id', 'r.id')
      .whereNull('e.refund_id')
      .where('r.status', 'completed')
      .whereRaw(`r.created_at < now() - interval '45 seconds'`)
      .whereRaw(`r.created_at > now() - interval '3 days'`)
      .orderBy('r.created_at')
      .limit(20)
      .select<{ id: string; created_by: string }[]>('r.id', 'r.created_by');

    for (const refund of missing) {
      const done = await this.afterRefund(
        refund.id,
        await this.inferInput(refund.id),
        refund.created_by,
      );

      if (done) count += 1;
    }

    const failed = await this.db()('ret_refund_effects as e')
      .withSchema(APP)
      .join('pos_refunds as r', 'r.id', 'e.refund_id')
      .where((w) => {
        void w.where('e.stock_status', 'failed').orWhere((p) => {
          void p
            .where('e.stock_status', 'processing')
            .whereRaw(`e.created_at < now() - interval '5 minutes'`);
        });
      })
      .where('e.attempts', '<', 5)
      .whereRaw(`e.created_at < now() - interval '2 minutes'`)
      .limit(10)
      .select<{ refund_id: string; created_by: string }[]>(
        'e.refund_id',
        'r.created_by',
      );

    for (const row of failed) {
      await this.retry(row.refund_id, row.created_by);
      count += 1;
    }

    return count;
  }

  /* ---------- read ---------- */

  async view(refundId: string): Promise<RefundEffectsView> {
    const effects = await this.effectsRow(refundId);
    const lines = await this.db()('ret_refund_lines')
      .withSchema(APP)
      .where({ refund_id: refundId })
      .select<RefundLineEffectRow[]>('*');
    const stockReturns = await this.db()('ret_stock_returns')
      .withSchema(APP)
      .where({ refund_id: refundId })
      .orderBy('created_at')
      .select<StockReturnRow[]>('*');

    return { effects: effects ?? null, lines, stock_returns: stockReturns };
  }

  private effectsRow(refundId: string): Promise<RefundEffectsRow | undefined> {
    return this.db()('ret_refund_effects')
      .withSchema(APP)
      .where({ refund_id: refundId })
      .select<RefundEffectsRow[]>('*')
      .first();
  }

  private refundRow(refundId: string): Promise<RefundRow | undefined> {
    return this.db()('pos_refunds')
      .withSchema(APP)
      .where({ id: refundId })
      .select<RefundRow[]>('*')
      .first();
  }

  /* ---------- the work ---------- */

  private async claim(
    refund: RefundRow,
    input: ReturnRequestInput,
  ): Promise<boolean> {
    const inserted = await this.db()('ret_refund_effects')
      .withSchema(APP)
      .insert({
        refund_id: refund.id,
        order_id: refund.order_id,
        branch_id: refund.branch_id,
        mode: input.mode,
        request: JSON.stringify(input),
        attempts: 1,
      })
      .onConflict('refund_id')
      .ignore()
      .returning<{ refund_id: string }[]>('refund_id');

    return inserted.length > 0;
  }

  private async execute(
    refund: RefundRow,
    input: ReturnRequestInput,
    userId: string,
  ): Promise<void> {
    let failure: string | null = null;

    try {
      await this.db().transaction(async (trx) => {
        await this.apply(trx, refund, input, userId);
      });
    } catch (error) {
      failure = (error instanceof Error ? error.message : String(error)).slice(
        0,
        500,
      );
      this.logger.warn(
        `Stock return of refund ${refund.id} failed: ${failure}`,
      );
    }

    if (failure !== null) {
      await this.db()('ret_refund_effects')
        .withSchema(APP)
        .where({ refund_id: refund.id })
        .update({ stock_status: 'failed', stock_error: failure });
    }

    await this.drawerSnapshot(refund);
  }

  private async apply(
    trx: Knex.Transaction,
    refund: RefundRow,
    input: ReturnRequestInput,
    userId: string,
  ): Promise<void> {
    const order = await trx('pos_orders')
      .withSchema(APP)
      .where({ id: refund.order_id })
      .forUpdate()
      .select<OrderRow[]>('*')
      .first();

    if (!order) throw new Error('The order of the refund was not found.');

    const settings = await this.settings.get(order.branch_id);
    const scope: DataScope = {
      all_branches: false,
      branch_ids: [order.branch_id],
      excluded_branch_ids: [],
    };
    const lines = await trx('pos_refund_lines as rl')
      .withSchema(APP)
      .join('pos_order_lines as l', 'l.id', 'rl.order_line_id')
      .where('rl.refund_id', refund.id)
      .select<RefundLineJoin[]>(
        'rl.order_line_id',
        'rl.quantity',
        'l.item_id',
        'l.name',
        'l.quantity as line_quantity',
      );
    let restockedCost = new Decimal(0);
    let wasteCost = new Decimal(0);
    let moved = 0;
    let missing = 0;

    for (const line of lines) {
      const quantity = new Decimal(line.quantity);
      const decision = this.decide(input, settings, refund, line.order_line_id);
      let stockCost = new Decimal(0);
      let note: string | null = null;

      if (decision.disposition === 'restock') {
        const result = await this.restock(
          trx,
          refund,
          line,
          quantity,
          userId,
          scope,
        );

        stockCost = result.cost;
        note = result.note;
        restockedCost = restockedCost.plus(result.cost);
        moved += result.moved;

        if (result.moved === 0) missing += 1;
      } else if (decision.disposition === 'waste') {
        const lineRow = await trx('pos_order_lines')
          .withSchema(APP)
          .where({ id: line.order_line_id })
          .select<OrderLineRow[]>('*')
          .first();

        if (lineRow) {
          stockCost = await this.wasteCost(trx, lineRow, quantity);
          wasteCost = wasteCost.plus(stockCost);
          await this.hooks.recordWaste(
            trx,
            order,
            lineRow,
            quantity,
            refund.reason_code,
            `Return ${refund.refund_no}${refund.reason ? `: ${refund.reason}` : ''}`.slice(
              0,
              500,
            ),
            userId,
            refund.approved_by,
          );
        }
      }

      await trx('ret_refund_lines')
        .withSchema(APP)
        .insert({
          refund_id: refund.id,
          order_line_id: line.order_line_id,
          item_id: line.item_id,
          item_name: line.name.slice(0, 150),
          quantity: quantity.toFixed(4),
          disposition: decision.disposition,
          disposition_source: decision.source,
          stock_cost: stockCost.toFixed(4),
          note,
        })
        .onConflict(['refund_id', 'order_line_id'])
        .merge();
    }

    const status: StockStatus =
      moved === 0 ? 'none' : missing > 0 ? 'partial' : 'done';

    await trx('ret_refund_effects')
      .withSchema(APP)
      .where({ refund_id: refund.id })
      .update({
        stock_status: status,
        stock_error: null,
        restocked_cost: restockedCost.toFixed(4),
        waste_cost: wasteCost.toFixed(4),
        processed_at: new Date(),
      });

    await this.events.append(
      trx,
      order.id,
      'return_stock_processed',
      userId,
      {
        refund_id: refund.id,
        refund_no: refund.refund_no,
        stock_status: status,
        restocked_cost: restockedCost.toFixed(3),
        waste_cost: wasteCost.toFixed(3),
      },
      { reason: refund.reason_code },
    );
  }

  private decide(
    input: ReturnRequestInput,
    settings: ReturnSettingsView,
    refund: RefundRow,
    lineId: string,
  ): Decision {
    if (input.mode === 'amount')
      return { disposition: 'none', source: 'amount' };

    const explicit = input.line_dispositions[lineId];

    if (explicit) return { disposition: explicit, source: 'explicit' };

    if (input.default_disposition) {
      return { disposition: input.default_disposition, source: 'request' };
    }

    if (settings.waste_reason_codes.includes(refund.reason_code)) {
      return { disposition: 'waste', source: 'reason' };
    }

    if (settings.none_reason_codes.includes(refund.reason_code)) {
      return { disposition: 'none', source: 'reason' };
    }

    return {
      disposition: settings.auto_restock
        ? settings.default_disposition
        : 'none',
      source: 'default',
    };
  }

  /* the share of the ingredients that the sale issued, put back */
  private async restock(
    trx: Knex.Transaction,
    refund: RefundRow,
    line: RefundLineJoin,
    quantity: Decimal,
    userId: string,
    scope: DataScope,
  ): Promise<RestockResult> {
    const links = await trx('pos_line_stock_movements')
      .withSchema(APP)
      .where({ line_id: line.order_line_id })
      .whereNull('reversed_at')
      .orderBy('created_at')
      .forUpdate()
      .select<LinkRow[]>(
        'id',
        'line_id',
        'movement_id',
        'inventory_item_id',
        'warehouse_id',
      );

    if (links.length === 0) {
      return { cost: new Decimal(0), moved: 0, note: 'no_stock_movements' };
    }

    const lineQty = new Decimal(line.line_quantity);
    const ratio = lineQty.gt(0)
      ? Decimal.min(1, quantity.div(lineQty))
      : new Decimal(1);
    const reason = `POS return ${refund.refund_no}`;
    let cost = new Decimal(0);
    let moved = 0;

    for (const link of links) {
      const movement = await trx('inv_stock_movements')
        .withSchema(APP)
        .where({ id: link.movement_id })
        .select<MovementRow[]>('id', 'qty_signed', 'batch_id', 'location_id')
        .first();

      if (!movement) continue;

      const total = new Decimal(movement.qty_signed).abs();
      const doneRows = await trx('ret_stock_returns')
        .withSchema(APP)
        .where({ link_id: link.id })
        .select<{ s: string | null }[]>(trx.raw('SUM(qty)::text as s'));
      const already = new Decimal(doneRows[0]?.s ?? 0);
      const remaining = total.minus(already);
      const take = Decimal.min(remaining, total.mul(ratio)).toDecimalPlaces(
        4,
        Decimal.ROUND_HALF_UP,
      );

      if (!take.gt(0)) continue;

      const whole = already.isZero() && take.gte(total.minus(EPSILON));
      let rows: { id: string; total_cost: string | null }[];

      if (whole) {
        rows = await this.stock.postInternalReversal(
          trx,
          link.movement_id,
          reason,
          userId,
        );
        await trx('pos_line_stock_movements')
          .withSchema(APP)
          .where({ id: link.id })
          .update({
            reversed_movement_id: rows[0]?.id ?? null,
            reversed_at: new Date(),
          });
      } else {
        rows = await this.stock.postInternalAdjustment(
          trx,
          {
            item_id: link.inventory_item_id,
            warehouse_id: link.warehouse_id,
            location_id: movement.location_id,
            batch_id: movement.batch_id,
            qty_signed: take.toFixed(4),
            reason,
            source_type: 'pos_return',
            source_ref_id: refund.id,
          },
          userId,
          scope,
        );
      }

      const rowCost = rows.reduce(
        (sum, r) => sum.plus(new Decimal(r.total_cost ?? 0).abs()),
        new Decimal(0),
      );

      await trx('ret_stock_returns')
        .withSchema(APP)
        .insert({
          refund_id: refund.id,
          order_line_id: line.order_line_id,
          link_id: link.id,
          inventory_item_id: link.inventory_item_id,
          warehouse_id: link.warehouse_id,
          qty: take.toFixed(4),
          mode: whole ? 'reversal' : 'adjustment',
          source_movement_id: link.movement_id,
          movement_id: rows[0]?.id ?? null,
          cost: rowCost.toFixed(4),
        });
      cost = cost.plus(rowCost);
      moved += 1;
    }

    return {
      cost,
      moved,
      note: moved === 0 ? 'nothing_left_to_restock' : null,
    };
  }

  /* cost of the issued ingredients, pro rata to the quantity (same rule as PostSendHooks.recordWaste) */
  private async wasteCost(
    trx: Knex.Transaction,
    line: OrderLineRow,
    quantity: Decimal,
  ): Promise<Decimal> {
    const sum = await trx('pos_line_stock_movements')
      .withSchema(APP)
      .where({ line_id: line.id })
      .whereNull('reversed_at')
      .select<{ total: string | null }[]>(
        trx.raw('SUM(total_cost)::text as total'),
      );
    const lineQty = new Decimal(line.quantity);

    return new Decimal(sum[0]?.total ?? 0)
      .mul(quantity)
      .div(lineQty.gt(0) ? lineQty : 1)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  }

  /* what the drawer looks like after the refund (expected cash already includes it) */
  private async drawerSnapshot(refund: RefundRow): Promise<void> {
    try {
      const expected = new Decimal(
        await expectedAmount(this.db(), refund.cash_session_id),
      );

      await this.db()('ret_refund_effects')
        .withSchema(APP)
        .where({ refund_id: refund.id })
        .update({
          cash_session_id: refund.cash_session_id,
          drawer_cash_out: refund.method === 'cash' ? refund.amount : '0',
          drawer_expected_after: expected.toFixed(4),
          drawer_shortfall: refund.method === 'cash' && expected.lt(0),
        });
    } catch (error) {
      this.logger.warn(
        `Drawer snapshot of refund ${refund.id} failed: ${String(error)}`,
      );
    }
  }

  /* a refund nobody described (job path): equal ratios on every line below 100% = an amount refund */
  private async inferInput(refundId: string): Promise<ReturnRequestInput> {
    const rows = await this.db()('pos_refund_lines as rl')
      .withSchema(APP)
      .join('pos_order_lines as l', 'l.id', 'rl.order_line_id')
      .where('rl.refund_id', refundId)
      .select<{ quantity: string; line_quantity: string }[]>(
        'rl.quantity',
        'l.quantity as line_quantity',
      );
    const ratios = rows
      .filter((r) => new Decimal(r.line_quantity).gt(0))
      .map((r) => new Decimal(r.quantity).div(r.line_quantity));
    const first = ratios[0];
    const looksLikeAmount =
      ratios.length > 1 &&
      first !== undefined &&
      first.lt(new Decimal('0.9999')) &&
      ratios.every((r) => r.minus(first).abs().lt(new Decimal('0.0005')));

    return {
      mode: looksLikeAmount ? 'amount' : 'lines',
      line_dispositions: {},
      default_disposition: null,
    };
  }
}
