import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import type { CreateRefundDto, RefundMethod } from '../orders/dto/refund.dto';
import type { InvoiceRow, OrderRow, PaymentRow } from '../orders/orders.types';
import { RefundsService } from '../orders/refunds.service';
import { expectedAmount } from '../sessions/ses-common';

import type { CreateReturnDto, ReturnReportQueryDto } from './dto/returns.dto';
import { ReturnsAutomationService } from './returns-automation.service';
import { ReturnSettingsService } from './returns-settings.service';

const APP = 'app';

interface SnapshotLine {
  id: string;
  item_id: string;
  name?: string;
  quantity: string;
  tax: { line_total: string } | null;
}

/* the method of the original tender -> the refund method */
const ORIGINAL_METHOD: Record<string, RefundMethod> = {
  cash: 'cash',
  cheque: 'cash',
  card: 'card',
  wallet: 'wallet',
  bank_transfer: 'bank_transfer',
  on_account: 'on_account',
  credit: 'credit',
  loyalty_points: 'loyalty_points',
  gift_card: 'gift_card',
};

const TARGET_METHOD: Record<string, RefundMethod> = {
  cash: 'cash',
  card: 'card',
  wallet: 'wallet',
  store_credit: 'credit',
  bank_transfer: 'bank_transfer',
  on_account: 'on_account',
  loyalty_points: 'loyalty_points',
  gift_card: 'gift_card',
};

export interface GroupRow {
  key: string;
  count: string;
  amount: string;
}

export interface DispositionRow {
  disposition: string;
  lines: string;
  quantity: string;
  stock_cost: string;
}

export interface ItemRow {
  item_id: string;
  item_name: string;
  quantity: string;
  stock_cost: string;
}

export interface TotalsRow {
  refunds: string;
  amount: string;
  cash_out: string;
  restocked_cost: string;
  waste_cost: string;
  shortfalls: string;
}

/*
 * RET - the staff-facing side: one call that creates the refund with
 * dispositions and "refund to the original tender", the returnable view of an
 * order, the per-branch report and the drawer view. The refund itself is
 * RefundsService.create (unchanged rules: permission or manager PIN, open
 * shift + cash session on the terminal, exact balance, journal reversal,
 * loyalty / promotion reversal, e-invoice credit note).
 */
@Injectable()
export class ReturnsOrdersService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly refunds: RefundsService,
    private readonly automation: ReturnsAutomationService,
    private readonly settings: ReturnSettingsService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ---------- create ---------- */

  async createReturn(
    orderId: string,
    dto: CreateReturnDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ip: string | null,
  ) {
    const order = await this.orderOf(orderId);

    assertBranchInScope(scope, order.branch_id);

    if ((dto.lines ? 1 : 0) + (dto.amount !== undefined ? 1 : 0) !== 1) {
      throw new UnprocessableEntityException({
        code: 'POS_REFUND_SCOPE_INVALID',
        message: 'Return either some lines or one amount.',
      });
    }

    if (dto.amount !== undefined && dto.default_disposition) {
      throw new UnprocessableEntityException({
        code: 'RET_AMOUNT_HAS_NO_STOCK',
        message:
          'An amount-only return does not move stock; remove default_disposition.',
      });
    }

    const settings = await this.settings.get(order.branch_id);
    const lines = dto.lines?.map((l) => ({
      line_id: l.line_id,
      quantity: l.quantity,
      disposition: l.disposition,
    }));

    /* P1: "original" = each tender that paid the order gets its own share back */
    if (dto.refund_to === 'original') {
      const original = await this.refunds.createOriginal(
        orderId,
        {
          terminal_id: dto.terminal_id,
          lines,
          amount: dto.amount,
          default_disposition: dto.default_disposition,
          reason_code: dto.reason_code,
          reason: dto.reason,
          reference: dto.reference,
          approver_pin: dto.approver_pin,
          client_generated_id: dto.client_generated_id,
        },
        user,
        scope,
        ip,
        {
          onCashLeg: async (amount: Decimal) => {
            if (settings.block_cash_over_drawer) {
              await this.assertDrawerAmount(dto.terminal_id, amount);
            }
          },
        },
      );
      const methods = original.split_refunds.map((r) => r.method);

      return {
        ...original,
        refund_method: methods.length === 1 ? methods[0] : 'split',
        refund_to: dto.refund_to,
      };
    }

    const method: RefundMethod = TARGET_METHOD[dto.refund_to] ?? 'cash';

    if (method === 'cash' && settings.block_cash_over_drawer) {
      await this.assertDrawer(order, dto);
    }

    const refundDto: CreateRefundDto = {
      terminal_id: dto.terminal_id,
      method,
      lines,
      amount: dto.amount,
      default_disposition: dto.default_disposition,
      reason_code: dto.reason_code,
      reason: dto.reason,
      reference: dto.reference,
      approver_pin: dto.approver_pin,
      client_generated_id: dto.client_generated_id,
    };
    const refund = await this.refunds.create(
      orderId,
      refundDto,
      user,
      scope,
      ip,
    );

    return { ...refund, refund_method: method, refund_to: dto.refund_to };
  }

  /* cash refunds may not take the drawer below zero when the branch says so */
  private async assertDrawer(
    order: OrderRow,
    dto: CreateReturnDto,
  ): Promise<void> {
    const invoice = await this.invoiceOf(order.id);

    await this.assertDrawerAmount(dto.terminal_id, this.estimate(invoice, dto));
  }

  private async assertDrawerAmount(
    terminalId: string,
    estimate: Decimal,
  ): Promise<void> {
    const session = await this.db()('ses_cash_sessions')
      .withSchema(APP)
      .where({ terminal_id: terminalId, status: 'open' })
      .select<{ id: string }[]>('id')
      .first();

    if (!session) return;

    const expected = new Decimal(await expectedAmount(this.db(), session.id));

    if (estimate.gt(expected)) {
      throw new UnprocessableEntityException({
        code: 'RET_DRAWER_INSUFFICIENT',
        message: 'The cash drawer does not hold enough cash for this refund.',
        drawer_cash: expected.toFixed(3),
        refund_estimate: estimate.toFixed(3),
      });
    }
  }

  private estimate(invoice: InvoiceRow, dto: CreateReturnDto): Decimal {
    if (dto.amount !== undefined) return new Decimal(dto.amount);

    const snapshot = invoice.snapshot as { lines?: SnapshotLine[] } | null;
    let sum = new Decimal(0);

    for (const item of dto.lines ?? []) {
      const line = snapshot?.lines?.find((l) => l.id === item.line_id);

      if (line?.tax && new Decimal(line.quantity).gt(0)) {
        sum = sum.plus(
          new Decimal(line.tax.line_total)
            .mul(item.quantity)
            .div(line.quantity),
        );
      }
    }

    return sum;
  }

  /* ---------- returnable view ---------- */

  async returnable(orderId: string, scope: DataScope) {
    const order = await this.orderOf(orderId);

    assertBranchInScope(scope, order.branch_id);

    const invoice = await this.invoiceOf(orderId);
    const snapshot = invoice.snapshot as { lines?: SnapshotLine[] } | null;
    const done = await this.db()('pos_refund_lines as rl')
      .withSchema(APP)
      .join('pos_refunds as r', 'r.id', 'rl.refund_id')
      .where('r.invoice_id', invoice.id)
      .where('r.status', 'completed')
      .groupBy('rl.order_line_id')
      .select<{ order_line_id: string; qty: string }[]>(
        'rl.order_line_id',
        this.db().raw('SUM(rl.quantity)::text as qty'),
      );
    const doneQty = new Map(done.map((d) => [d.order_line_id, d.qty]));
    const stock = await this.db()('pos_line_stock_movements')
      .withSchema(APP)
      .whereIn(
        'line_id',
        (snapshot?.lines ?? []).map((l) => l.id),
      )
      .whereNull('reversed_at')
      .groupBy('line_id')
      .select<{ line_id: string; n: string; cost: string | null }[]>(
        'line_id',
        this.db().raw('COUNT(*)::text as n'),
        this.db().raw('SUM(total_cost)::text as cost'),
      );
    const stockOf = new Map(stock.map((s) => [s.line_id, s]));
    const lines = (snapshot?.lines ?? []).map((l) => {
      const returned = new Decimal(doneQty.get(l.id) ?? 0);
      const left = Decimal.max(0, new Decimal(l.quantity).minus(returned));
      const st = stockOf.get(l.id);

      return {
        line_id: l.id,
        item_id: l.item_id,
        name: l.name ?? null,
        sold_quantity: new Decimal(l.quantity).toFixed(4),
        returned_quantity: returned.toFixed(4),
        returnable_quantity: left.toFixed(4),
        line_total: l.tax?.line_total ?? null,
        stock_movements: st ? Number(st.n) : 0,
        issued_cost: st?.cost ?? '0',
      };
    });
    const payments = await this.db()('pos_payments')
      .withSchema(APP)
      .where({ order_id: orderId, status: 'completed' })
      .orderBy('created_at')
      .select<PaymentRow[]>('*');
    const settings = await this.settings.get(order.branch_id);

    return {
      order_id: order.id,
      status: order.status,
      refundable: ['paid', 'closed'].includes(order.status),
      grand_total: invoice.grand_total,
      refunded_total: order.refunded_total,
      remaining: new Decimal(invoice.grand_total)
        .minus(order.refunded_total)
        .toFixed(4),
      lines,
      payments: payments.map((p) => ({
        id: p.id,
        method: p.method,
        amount: p.amount,
        restored_amount: p.restored_amount,
        reference: p.reference,
        refund_method: ORIGINAL_METHOD[p.method] ?? 'cash',
      })),
      settings,
    };
  }

  /* ---------- report / drawer ---------- */

  async report(query: ReturnReportQueryDto, scope: DataScope) {
    if (query.branch_id) assertBranchInScope(scope, query.branch_id);

    const filter = (
      q: Knex.QueryBuilder,
      dateColumn: string,
      branchColumn: string,
    ) => {
      applyBranchScope(q, branchColumn, scope);

      if (query.branch_id) void q.where(branchColumn, query.branch_id);
      if (query.from) void q.where(dateColumn, '>=', query.from);
      if (query.to) void q.where(dateColumn, '<=', query.to);
    };
    const db = this.db();
    const totalsQ = db('pos_refunds as r')
      .withSchema(APP)
      .leftJoin('ret_refund_effects as e', 'e.refund_id', 'r.id')
      .where('r.status', 'completed');

    filter(totalsQ, 'r.business_date', 'r.branch_id');

    const totals = await totalsQ.select<TotalsRow[]>(
      db.raw('COUNT(*)::text as refunds'),
      db.raw('COALESCE(SUM(r.amount), 0)::text as amount'),
      db.raw(
        `COALESCE(SUM(r.amount) FILTER (WHERE r.method = 'cash'), 0)::text as cash_out`,
      ),
      db.raw('COALESCE(SUM(e.restocked_cost), 0)::text as restocked_cost'),
      db.raw('COALESCE(SUM(e.waste_cost), 0)::text as waste_cost'),
      db.raw('COUNT(*) FILTER (WHERE e.drawer_shortfall)::text as shortfalls'),
    );
    const group = async (column: 'method' | 'reason_code') => {
      const q = db('pos_refunds as r')
        .withSchema(APP)
        .where('r.status', 'completed');

      filter(q, 'r.business_date', 'r.branch_id');

      return q
        .groupBy(`r.${column}`)
        .orderByRaw('SUM(r.amount) DESC')
        .select<GroupRow[]>(
          db.raw(`r.${column} as key`),
          db.raw('COUNT(*)::text as count'),
          db.raw('SUM(r.amount)::text as amount'),
        );
    };
    const dispQ = db('ret_refund_lines as rl')
      .withSchema(APP)
      .join('pos_refunds as r', 'r.id', 'rl.refund_id')
      .where('r.status', 'completed');

    filter(dispQ, 'r.business_date', 'r.branch_id');

    const itemQ = db('ret_refund_lines as rl')
      .withSchema(APP)
      .join('pos_refunds as r', 'r.id', 'rl.refund_id')
      .where('r.status', 'completed');

    filter(itemQ, 'r.business_date', 'r.branch_id');

    const statusQ = db('ret_refund_effects as e')
      .withSchema(APP)
      .join('pos_refunds as r', 'r.id', 'e.refund_id');

    filter(statusQ, 'r.business_date', 'r.branch_id');

    return {
      totals: totals[0] ?? null,
      by_method: await group('method'),
      by_reason: await group('reason_code'),
      by_disposition: await dispQ
        .groupBy('rl.disposition')
        .select<DispositionRow[]>(
          'rl.disposition',
          db.raw('COUNT(*)::text as lines'),
          db.raw('SUM(rl.quantity)::text as quantity'),
          db.raw('SUM(rl.stock_cost)::text as stock_cost'),
        ),
      top_items: await itemQ
        .groupBy('rl.item_id', 'rl.item_name')
        .orderByRaw('SUM(rl.quantity) DESC')
        .limit(10)
        .select<ItemRow[]>(
          'rl.item_id',
          'rl.item_name',
          db.raw('SUM(rl.quantity)::text as quantity'),
          db.raw('SUM(rl.stock_cost)::text as stock_cost'),
        ),
      stock_status: await statusQ
        .groupBy('e.stock_status')
        .select<{ stock_status: string; count: string }[]>(
          'e.stock_status',
          db.raw('COUNT(*)::text as count'),
        ),
    };
  }

  /* cash refunds of one cash session and what the drawer should hold */
  async drawer(cashSessionId: string, scope: DataScope) {
    const session = await this.db()('ses_cash_sessions')
      .withSchema(APP)
      .where({ id: cashSessionId })
      .select<
        {
          id: string;
          terminal_id: string;
          opening_float: string;
          status: string;
        }[]
      >('id', 'terminal_id', 'opening_float', 'status')
      .first();

    if (!session) {
      throw new NotFoundException({
        code: 'POS_CASH_SESSION_NOT_FOUND',
        message: 'Cash session was not found.',
      });
    }

    const terminal = await this.db()('pos_terminals')
      .withSchema(APP)
      .where({ id: session.terminal_id })
      .select<{ branch_id: string }[]>('branch_id')
      .first();

    if (!terminal) {
      throw new ConflictException({
        code: 'POS_TERMINAL_INVALID',
        message: 'The terminal of the session was not found.',
      });
    }

    assertBranchInScope(scope, terminal.branch_id);

    const rows = await this.db()('pos_refunds as r')
      .withSchema(APP)
      .leftJoin('ret_refund_effects as e', 'e.refund_id', 'r.id')
      .where('r.cash_session_id', cashSessionId)
      .where('r.status', 'completed')
      .orderBy('r.created_at')
      .select<
        {
          id: string;
          refund_no: string;
          method: string;
          amount: string;
          created_at: Date;
          drawer_expected_after: string | null;
          drawer_shortfall: boolean | null;
        }[]
      >(
        'r.id',
        'r.refund_no',
        'r.method',
        'r.amount',
        'r.created_at',
        'e.drawer_expected_after',
        'e.drawer_shortfall',
      );
    const cashOut = rows
      .filter((r) => r.method === 'cash')
      .reduce((sum, r) => sum.plus(r.amount), new Decimal(0));

    return {
      cash_session_id: session.id,
      status: session.status,
      opening_float: session.opening_float,
      expected_cash: await expectedAmount(this.db(), session.id),
      cash_refunds_total: cashOut.toFixed(4),
      refunds: rows,
    };
  }

  /* ---------- helpers ---------- */

  private async orderOf(orderId: string): Promise<OrderRow> {
    const order = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<OrderRow[]>('*')
      .first();

    if (!order) {
      throw new NotFoundException({
        code: 'POS_ORDER_NOT_FOUND',
        message: 'Order was not found.',
      });
    }

    return order;
  }

  private async invoiceOf(orderId: string): Promise<InvoiceRow> {
    const invoice = await this.db()('pos_invoices')
      .withSchema(APP)
      .where({ order_id: orderId })
      .select<InvoiceRow[]>('*')
      .first();

    if (!invoice) {
      throw new ConflictException({
        code: 'POS_INVOICE_NOT_FOUND',
        message: 'The order has no invoice to return.',
      });
    }

    return invoice;
  }

  /* retry the stock return of a refund */
  async retryStock(
    refundId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    await this.effectsFor(refundId, scope);
    await this.automation.retry(refundId, user.claims.sub);

    return this.effectsFor(refundId, scope);
  }

  async effectsFor(refundId: string, scope: DataScope) {
    const refund = await this.db()('pos_refunds')
      .withSchema(APP)
      .where({ id: refundId })
      .select<{ id: string; branch_id: string; refund_no: string }[]>(
        'id',
        'branch_id',
        'refund_no',
      )
      .first();

    if (!refund) {
      throw new NotFoundException({
        code: 'POS_REFUND_NOT_FOUND',
        message: 'Refund was not found.',
      });
    }

    assertBranchInScope(scope, refund.branch_id);

    return {
      refund_no: refund.refund_no,
      ...(await this.automation.view(refundId)),
    };
  }
}
