import {
  ConflictException,
  ForbiddenException,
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
import { hasPermissionForBranch } from '../../../auth/authorization/permission-check';
import { DatabaseService } from '../../../database/database.service';
import type { MappingKey } from '../../accounting/accounting.constants';
import type { PostingLineInput } from '../../accounting/journal-entries/journal-entries.types';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import { CrmStatsService } from '../../crm/stats/crm-stats.service';
import { EinvoiceService } from '../../einvoicing/einvoice.service';
import { WalletService } from '../../crm/wallet/wallet.service';
import { LoyaltyService } from '../../loyalty/points/loyalty.service';
import { PayPosBridgeService } from '../../payments/bridge/pay-pos-bridge.service';
import { PosAuthService } from '../auth/pos-auth.service';
import { ReturnsAutomationService } from '../returns/returns-automation.service';
import { TerminalsService } from '../terminals/terminals.service';

import type {
  CreateRefundDto,
  ListRefundsQueryDto,
  RefundMethod,
} from './dto/refund.dto';
import { MATCH_MARGIN, salesKey, TENDER_ACCOUNT } from './invoices.service';
import { OrderEventsService } from './order-events.service';
import type {
  InvoiceRow,
  OrderRow,
  PaymentRow,
  RefundRow,
} from './orders.types';
import { PosPromotionsService } from './pos-promotions.service';

const APP = 'app';

interface SnapshotLine {
  id: string;
  item_id: string;
  quantity: string;
  tax: {
    net_amount: string;
    sales_tax_amount: string;
    service_charge_amount: string;
    /* X5: absent on invoices issued before the special tax existed */
    special_tax_amount?: string;
    line_total: string;
  } | null;
}

/* the credit lines of a refund to points / gift card and what LOY did */
interface TenderRestore {
  lines: PostingLineInput[];
  info: Record<string, unknown>;
}

/* P1: the tender that paid the order -> the refund method that goes back to it */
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

/* internal tenders first, money that leaves through a provider last (a later failure rolls everything back) */
const LEG_ORDER: Record<string, number> = {
  loyalty_points: 1,
  gift_card: 2,
  credit: 3,
  on_account: 4,
  wallet: 5,
  cash: 6,
  bank_transfer: 7,
  card: 8,
};

/* one tender's share of a "refund to original" */
export interface RefundLeg {
  method: RefundMethod;
  amount: Decimal;
  reference: string | undefined;
}

export interface OriginalRefundOptions {
  /* called with the cash share before anything is written (drawer check) */
  onCashLeg?: (amount: Decimal) => Promise<void>;
}

interface Share {
  line_id: string;
  item_id: string;
  quantity: Decimal;
  net: Decimal;
  tax: Decimal;
  charge: Decimal;
  /* X5: the special tax given back with the line */
  special: Decimal;
}

/*
 * Refunds: a credit note linked to the paid order. The invoice is never
 * edited; the sale is reversed in the accounts and the money goes out of
 * the cash session (or the card / wallet / bank / customer account) of the
 * terminal that pays it.
 */
@Injectable()
export class RefundsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly posting: PostingService,
    private readonly mappings: MappingsService,
    private readonly events: OrderEventsService,
    private readonly posAuth: PosAuthService,
    private readonly terminals: TerminalsService,
    private readonly wallet: WalletService,
    private readonly crmStats: CrmStatsService,
    private readonly loyalty: LoyaltyService,
    private readonly promos: PosPromotionsService,
    private readonly einvoice: EinvoiceService,
    private readonly returns: ReturnsAutomationService,
    private readonly payBridge: PayPosBridgeService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private can(user: AuthenticatedUserContext, code: string, branchId: string) {
    return hasPermissionForBranch(
      user.authorization.assignments,
      code,
      branchId,
    );
  }

  /* ---------- read ---------- */

  async get(id: string, user: AuthenticatedUserContext, scope: DataScope) {
    const refund = await this.db()('pos_refunds')
      .withSchema(APP)
      .where({ id })
      .select<RefundRow[]>('*')
      .first();

    if (!refund) {
      throw new NotFoundException({
        code: 'POS_REFUND_NOT_FOUND',
        message: 'Refund was not found.',
      });
    }

    this.assertView(refund.branch_id, user, scope);

    const lines = await this.db()('pos_refund_lines')
      .withSchema(APP)
      .where({ refund_id: id })
      .select('*');

    return {
      ...refund,
      lines,
      einvoice: await this.einvoice.viewFor('pos_refund', refund.id),
    };
  }

  private assertView(
    branchId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): void {
    assertBranchInScope(scope, branchId);

    if (!this.can(user, 'pos.invoice.view', branchId)) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot view refunds in this branch.',
      });
    }
  }

  async listForOrder(
    orderId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const order = await this.db()('pos_orders')
      .withSchema(APP)
      .where({ id: orderId })
      .select<{ branch_id: string; refunded_total: string }[]>(
        'branch_id',
        'refunded_total',
      )
      .first();

    if (!order) {
      throw new NotFoundException({
        code: 'POS_ORDER_NOT_FOUND',
        message: 'Order was not found.',
      });
    }

    this.assertView(order.branch_id, user, scope);

    const items = await this.db()('pos_refunds')
      .withSchema(APP)
      .where({ order_id: orderId })
      .orderBy('created_at')
      .select<RefundRow[]>('*');

    return { items, refunded_total: order.refunded_total };
  }

  async list(query: ListRefundsQueryDto, scope: DataScope) {
    const q = this.db()('pos_refunds')
      .withSchema(APP)
      .orderBy('created_at', 'desc')
      .limit(query.limit ?? 50);

    applyBranchScope(q, 'branch_id', scope);

    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
      void q.where('branch_id', query.branch_id);
    }

    if (query.business_date) void q.where('business_date', query.business_date);

    return { items: await q.select<RefundRow[]>('*') };
  }

  /* ---------- create ---------- */

  async create(
    orderId: string,
    dto: CreateRefundDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ip: string | null,
  ) {
    const userId = user.claims.sub;
    const { refundId, tenderInfo } = await this.createCore(
      orderId,
      dto,
      user,
      scope,
      ip,
      null,
    );

    /* EIN: queue the credit note after the refund committed (never throws, fail-open) */
    await this.einvoice.enqueueForSource('pos_refund', refundId);

    /* N4_RET: returned items back to stock / waste log + drawer snapshot (idempotent, never throws) */
    const returnEffects = await this.returns.afterRefundDto(
      refundId,
      dto,
      userId,
    );

    return {
      ...(await this.get(refundId, user, scope)),
      tender_restore: tenderInfo,
      return_effects: returnEffects,
    };
  }

  /* runs the body inside the caller's transaction (split refunds) or its own */
  private async inTx(
    outer: Knex.Transaction | null,
    work: (trx: Knex.Transaction) => Promise<void>,
  ): Promise<void> {
    if (outer) {
      await work(outer);

      return;
    }

    await this.db().transaction(work);
  }

  /*
   * The transactional part of a refund. `outer` (P1 split refunds) lets
   * several refunds - one per tender - commit or roll back together.
   */
  private async createCore(
    orderId: string,
    dto: CreateRefundDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ip: string | null,
    outer: Knex.Transaction | null,
  ): Promise<{ refundId: string; tenderInfo: Record<string, unknown> | null }> {
    const userId = user.claims.sub;

    if ((dto.lines ? 1 : 0) + (dto.amount !== undefined ? 1 : 0) !== 1) {
      throw new UnprocessableEntityException({
        code: 'POS_REFUND_SCOPE_INVALID',
        message: 'Refund either some lines or one amount.',
      });
    }

    let refundId = '';
    let tenderInfo: Record<string, unknown> | null = null;

    await this.inTx(outer, async (trx) => {
      const order = await trx('pos_orders')
        .withSchema(APP)
        .where({ id: orderId })
        .forUpdate()
        .select<OrderRow[]>('*')
        .first();

      if (!order) {
        throw new NotFoundException({
          code: 'POS_ORDER_NOT_FOUND',
          message: 'Order was not found.',
        });
      }

      assertBranchInScope(scope, order.branch_id);

      if (dto.client_generated_id) {
        const dup = await trx('pos_refunds')
          .withSchema(APP)
          .where({
            terminal_id: dto.terminal_id,
            client_generated_id: dto.client_generated_id,
          })
          .select<{ id: string }[]>('id')
          .first();

        if (dup) {
          refundId = dup.id;

          return;
        }
      }

      if (!['paid', 'closed'].includes(order.status)) {
        throw new ConflictException({
          code: 'POS_ORDER_NOT_REFUNDABLE',
          message: `The order is ${order.status}; only a paid order can be refunded.`,
        });
      }

      const terminal = await trx('pos_terminals')
        .withSchema(APP)
        .where({ id: dto.terminal_id })
        .select<{ id: string; branch_id: string; status: string }[]>(
          'id',
          'branch_id',
          'status',
        )
        .first();

      if (
        !terminal ||
        terminal.status !== 'active' ||
        terminal.branch_id !== order.branch_id
      ) {
        throw new UnprocessableEntityException({
          code: 'POS_TERMINAL_INVALID',
          message: 'The terminal is not valid for this branch.',
        });
      }

      /* the refund needs the refund permission or a manager's PIN */
      let approvedBy = userId;
      let approvalChannel: 'pin' | 'remote' | null = null;

      if (!this.can(user, 'pos.refund.create', order.branch_id)) {
        if (!dto.approver_pin) {
          throw new ForbiddenException({
            code: 'POS_REFUND_APPROVAL_REQUIRED',
            message: 'A refund needs a manager approval (PIN).',
          });
        }

        const posTerminal = await this.terminals.get(terminal.id, scope);
        const approver = await this.posAuth.verifyApprover(
          posTerminal,
          dto.approver_pin,
          'pos.refund.approve',
          null,
          ip,
        );

        approvedBy = approver.id;
        approvalChannel = approver.approval_channel;
      }

      const shift = await trx('ses_shifts')
        .withSchema(APP)
        .where({ terminal_id: terminal.id, status: 'open' })
        .select<{ id: string; business_date: string }[]>('id', 'business_date')
        .first();
      const session = await trx('ses_cash_sessions')
        .withSchema(APP)
        .where({ terminal_id: terminal.id, status: 'open' })
        .select<{ id: string }[]>('id')
        .first();

      if (!shift || !session) {
        throw new ConflictException({
          code: 'POS_NO_OPEN_SHIFT',
          message: 'Open a work period and cash session on this terminal.',
        });
      }

      const invoice = await trx('pos_invoices')
        .withSchema(APP)
        .where({ order_id: order.id })
        .select<InvoiceRow[]>('*')
        .first();

      if (!invoice) {
        throw new ConflictException({
          code: 'POS_INVOICE_NOT_FOUND',
          message: 'The order has no invoice to refund.',
        });
      }

      let customerId: string | null = null;

      if (dto.method === 'on_account' || dto.method === 'credit') {
        customerId = order.customer_id;

        if (!customerId) {
          throw new UnprocessableEntityException({
            code: 'POS_CUSTOMER_REQUIRED',
            message: 'A refund to the customer account needs a customer.',
          });
        }
      }

      /* P1: cash only goes back when the order was (partly) paid in cash */
      if (dto.method === 'cash') {
        const cashPaid = await trx('pos_payments')
          .withSchema(APP)
          .where({ order_id: order.id, status: 'completed' })
          .whereIn('method', ['cash', 'cheque'])
          .count<{ count: string }[]>('id as count')
          .first();

        if (Number(cashPaid?.count ?? 0) === 0) {
          throw new UnprocessableEntityException({
            code: 'POS_REFUND_NO_CASH_PAYMENT',
            message:
              'The order was not paid in cash; refund by the method it was paid with.',
          });
        }
      }

      if (
        dto.method !== 'cash' &&
        dto.method !== 'on_account' &&
        dto.method !== 'credit' &&
        dto.method !== 'loyalty_points' &&
        dto.method !== 'gift_card' &&
        !dto.reference
      ) {
        throw new UnprocessableEntityException({
          code: 'POS_PAYMENT_REFERENCE_REQUIRED',
          message: 'A reference is required for this refund method.',
        });
      }

      const shares = await this.shares(trx, invoice, dto);
      const total = this.total(shares, dto);
      const refundedBefore = new Decimal(order.refunded_total);
      const paid = new Decimal(invoice.grand_total);
      const remaining = paid.minus(refundedBefore);

      if (total.gt(remaining.plus(MATCH_MARGIN))) {
        throw new UnprocessableEntityException({
          code: 'REFUND_EXCEEDS_PAID_AMOUNT',
          message: 'The refund is more than what can still be refunded.',
          refundable: remaining.toFixed(3),
        });
      }

      const net = shares.reduce((s, x) => s.plus(x.net), new Decimal(0));
      const tax = shares.reduce((s, x) => s.plus(x.tax), new Decimal(0));
      const charge = shares.reduce((s, x) => s.plus(x.charge), new Decimal(0));
      const special = shares.reduce(
        (s, x) => s.plus(x.special),
        new Decimal(0),
      );
      const year = Number(shift.business_date.slice(0, 4));
      const counter = await trx.raw<{ rows: { last_no: number }[] }>(
        `INSERT INTO ${APP}.pos_refund_counters (branch_id, refund_year, last_no)
         VALUES (?, ?, 1)
         ON CONFLICT (branch_id, refund_year)
         DO UPDATE SET last_no = ${APP}.pos_refund_counters.last_no + 1
         RETURNING last_no`,
        [order.branch_id, year],
      );
      const branch = await trx('branches')
        .withSchema(APP)
        .where({ id: order.branch_id })
        .select<{ code: string }[]>('code')
        .first();
      const refundNo = `RF-${branch?.code ?? 'BR'}-${year}-${String(
        counter.rows[0].last_no,
      ).padStart(6, '0')}`;

      const [refund] = await trx('pos_refunds')
        .withSchema(APP)
        .insert({
          refund_no: refundNo,
          order_id: order.id,
          invoice_id: invoice.id,
          branch_id: order.branch_id,
          terminal_id: terminal.id,
          shift_id: shift.id,
          cash_session_id: session.id,
          business_date: shift.business_date,
          method: dto.method,
          amount: total.toFixed(4),
          net_amount: net.toFixed(4),
          tax_amount: tax.toFixed(4),
          service_charge_amount: charge.toFixed(4),
          special_tax_amount: special.toFixed(4),
          currency_code: order.currency_code,
          customer_id: customerId,
          reason_code: dto.reason_code,
          reason: dto.reason ?? null,
          reference: dto.reference ?? null,
          approved_by: approvedBy,
          client_generated_id: dto.client_generated_id ?? null,
          created_by: userId,
        })
        .returning<RefundRow[]>('*');

      refundId = refund.id;

      await trx('pos_refund_lines')
        .withSchema(APP)
        .insert(
          shares.map((s) => ({
            refund_id: refund.id,
            order_line_id: s.line_id,
            quantity: s.quantity.toFixed(4),
            net_amount: s.net.toFixed(4),
            tax_amount: s.tax.toFixed(4),
            service_charge_amount: s.charge.toFixed(4),
            special_tax_amount: s.special.toFixed(4),
          })),
        );

      /* LOY: a refund to the original tender gives the points / card balance back */
      const tender =
        dto.method === 'loyalty_points' || dto.method === 'gift_card'
          ? await this.restoreTender(trx, order, refund, total, userId)
          : null;

      tenderInfo = tender?.info ?? null;

      const entryId = await this.post(
        trx,
        order,
        refund,
        shares,
        user,
        tender?.lines ?? null,
      );

      if (dto.method === 'credit' && customerId) {
        await this.wallet.refund(trx, {
          customer_id: customerId,
          amount: total,
          branch_id: order.branch_id,
          reference_id: refund.id,
          idempotency_key: `pos-refund:${refund.id}`,
          user_id: userId,
        });
      }

      await this.crmStats.afterRefund(
        trx,
        order.customer_id,
        total,
        refund.id,
        userId,
      );
      const refundedAfter = refundedBefore.plus(total);
      const full = paid.minus(refundedAfter).abs().lte(MATCH_MARGIN);

      /* LOY: the points earned by the invoice are taken back in proportion */
      if (paid.gt(0)) {
        await this.loyalty.reverseForRefund(trx, {
          invoiceId: invoice.id,
          refundId: refund.id,
          cumulativeRatio: Decimal.min(1, refundedAfter.div(paid)).toFixed(6),
          userId,
        });
      }

      /* PRM: a full refund releases the promotion counters and coupons */
      if (full) await this.promos.reverse(trx, order.id, 'full_refund', userId);

      await trx('pos_refunds')
        .withSchema(APP)
        .where({ id: refund.id })
        .update({ journal_entry_id: entryId });
      await trx('pos_orders')
        .withSchema(APP)
        .where({ id: order.id })
        .update({
          refunded_total: refundedAfter.toFixed(4),
          status: full ? 'refunded' : order.status,
          updated_at: new Date(),
        });

      if (full) {
        await trx('pos_invoices')
          .withSchema(APP)
          .where({ id: invoice.id })
          .update({ status: 'refunded' });
      }

      await this.events.append(
        trx,
        order.id,
        'refund_created',
        userId,
        {
          refund_id: refund.id,
          refund_no: refundNo,
          amount: total.toFixed(3),
          method: dto.method,
          approved_by: approvedBy,
          approval_channel: approvalChannel,
        },
        { reason: dto.reason_code },
      );

      /*
       * N1_PAY: a refund to the original card goes back through the payment
       * provider (idempotent by refund id). Last step of the transaction: a
       * provider refusal throws and the whole POS refund rolls back.
       */
      if (dto.method === 'card') {
        const cardRefund = await this.payBridge.refundForPosOrder(
          order.id,
          dto.reference ?? null,
          total.toFixed(4),
          `posrefund-${refund.id}`,
          userId,
        );

        if (cardRefund) {
          await this.events.append(trx, order.id, 'card_refund_sent', userId, {
            refund_id: refund.id,
            intent_id: cardRefund.intent_id,
            provider_refund_id: cardRefund.refund.provider_refund_id,
            status: cardRefund.refund.status,
          });
        }
      }
    });

    return { refundId, tenderInfo };
  }

  /*
   * P1: refund to the ORIGINAL tenders. The refund total is spread over the
   * tenders that paid the order in proportion to what each can still give
   * back (cash only up to the cash paid, points / gift card restored to the
   * customer / card, ...). One refund row per tender (so the drawer, the Z
   * report and the customer account keep working), all in ONE transaction.
   */
  async createOriginal(
    orderId: string,
    base: Omit<CreateRefundDto, 'method'>,
    user: AuthenticatedUserContext,
    scope: DataScope,
    ip: string | null,
    options: OriginalRefundOptions = {},
  ) {
    const userId = user.claims.sub;
    const probe: CreateRefundDto = { ...base, method: 'cash' };
    const cgid = base.client_generated_id ?? null;

    if (cgid) {
      const dup = await this.db()('pos_refunds')
        .withSchema(APP)
        .where({ terminal_id: base.terminal_id, client_generated_id: cgid })
        .select<{ id: string }[]>('id')
        .first();

      if (dup) {
        return {
          ...(await this.get(dup.id, user, scope)),
          tender_restore: null,
          return_effects: null,
          split_refunds: await this.siblings(base.terminal_id, cgid),
        };
      }
    }

    const created: { refundId: string; dto: CreateRefundDto }[] = [];
    const restores: Record<string, unknown>[] = [];

    await this.db().transaction(async (trx) => {
      const order = await trx('pos_orders')
        .withSchema(APP)
        .where({ id: orderId })
        .forUpdate()
        .select<OrderRow[]>('*')
        .first();

      if (!order) {
        throw new NotFoundException({
          code: 'POS_ORDER_NOT_FOUND',
          message: 'Order was not found.',
        });
      }

      assertBranchInScope(scope, order.branch_id);

      if (!['paid', 'closed'].includes(order.status)) {
        throw new ConflictException({
          code: 'POS_ORDER_NOT_REFUNDABLE',
          message: `The order is ${order.status}; only a paid order can be refunded.`,
        });
      }

      const invoice = await trx('pos_invoices')
        .withSchema(APP)
        .where({ order_id: order.id })
        .select<InvoiceRow[]>('*')
        .first();

      if (!invoice) {
        throw new ConflictException({
          code: 'POS_INVOICE_NOT_FOUND',
          message: 'The order has no invoice to refund.',
        });
      }

      const shares = await this.shares(trx, invoice, probe);
      const total = this.total(shares, probe);
      const legs = await this.planOriginal(trx, order, total, base.reference);
      const cashLeg = legs.find((l) => l.method === 'cash');

      if (cashLeg && options.onCashLeg) await options.onCashLeg(cashLeg.amount);

      const given = new Map<string, Decimal>();
      const legDtos: CreateRefundDto[] = [];

      for (const [index, leg] of legs.entries()) {
        const last = index === legs.length - 1;
        const legDto: CreateRefundDto = {
          ...probe,
          method: leg.method,
          reference: leg.reference,
          client_generated_id: !cgid
            ? undefined
            : index === 0
              ? cgid
              : `${cgid.slice(0, 60)}~${index}`,
        };

        if (legs.length > 1) {
          if (probe.lines) {
            const scaled = probe.lines
              .map((l) => {
                const wanted = new Decimal(l.quantity);
                const before = given.get(l.line_id) ?? new Decimal(0);
                const part = last
                  ? wanted.minus(before)
                  : wanted.mul(leg.amount).div(total).toDecimalPlaces(4);

                given.set(l.line_id, before.plus(part));

                return { ...l, quantity: part.toNumber() };
              })
              .filter((l) => l.quantity > 0);

            if (scaled.length > 0) {
              legDto.lines = scaled;
            } else {
              legDto.lines = undefined;
              legDto.amount = leg.amount.toNumber();
            }
          } else {
            legDto.amount = leg.amount.toNumber();
          }
        }

        legDtos.push(legDto);
      }

      for (const legDto of legDtos) {
        const result = await this.createCore(
          orderId,
          legDto,
          user,
          scope,
          ip,
          trx,
        );

        created.push({ refundId: result.refundId, dto: legDto });

        if (result.tenderInfo) restores.push(result.tenderInfo);
      }
    });

    const effects: unknown[] = [];

    for (const item of created) {
      await this.einvoice.enqueueForSource('pos_refund', item.refundId);
      effects.push(
        await this.returns.afterRefundDto(item.refundId, item.dto, userId),
      );
    }

    const split = await this.db()('pos_refunds')
      .withSchema(APP)
      .whereIn(
        'id',
        created.map((c) => c.refundId),
      )
      .orderBy('created_at')
      .select<
        { id: string; refund_no: string; method: string; amount: string }[]
      >('id', 'refund_no', 'method', 'amount');

    return {
      ...(await this.get(created[0].refundId, user, scope)),
      tender_restore: restores[0] ?? null,
      return_effects: effects[0] ?? null,
      split_refunds: split,
    };
  }

  private async siblings(terminalId: string, cgid: string) {
    const prefix = `${cgid.slice(0, 60)}~`;

    return this.db()('pos_refunds')
      .withSchema(APP)
      .where({ terminal_id: terminalId })
      .andWhere((w) => {
        void w
          .where('client_generated_id', cgid)
          .orWhereRaw('left(client_generated_id, ?) = ?', [
            prefix.length,
            prefix,
          ]);
      })
      .orderBy('created_at')
      .select<
        { id: string; refund_no: string; method: string; amount: string }[]
      >('id', 'refund_no', 'method', 'amount');
  }

  /* what each original tender can still give back and the share of this refund */
  private async planOriginal(
    trx: Knex.Transaction,
    order: OrderRow,
    total: Decimal,
    reference: string | undefined,
  ): Promise<RefundLeg[]> {
    const payments = await trx('pos_payments')
      .withSchema(APP)
      .where({ order_id: order.id, status: 'completed' })
      .orderBy('created_at')
      .select<PaymentRow[]>('*');

    if (payments.length === 0) {
      throw new UnprocessableEntityException({
        code: 'RET_NO_ORIGINAL_PAYMENT',
        message: 'The order has no completed payment to refund to.',
      });
    }

    const refunded = await trx('pos_refunds')
      .withSchema(APP)
      .where({ order_id: order.id, status: 'completed' })
      .groupBy('method')
      .select<{ method: string; total: string }[]>(
        'method',
        trx.raw('SUM(amount)::text as total'),
      );
    const refundedBy = new Map(refunded.map((r) => [r.method, r.total]));
    const caps = new Map<
      RefundMethod,
      { cap: Decimal; reference: string | undefined; fixed: boolean }
    >();

    for (const p of payments) {
      const method = ORIGINAL_METHOD[p.method] ?? 'cash';
      /* points / gift card are restored payment by payment (restored_amount) */
      const perPayment = method === 'loyalty_points' || method === 'gift_card';
      const entry = caps.get(method);

      if (perPayment) {
        const left = new Decimal(p.amount).minus(p.restored_amount);

        /* LOY restores one payment per refund: the first one with a balance */
        if (!entry && left.gt(0)) {
          caps.set(method, { cap: left, reference: undefined, fixed: true });
        }

        continue;
      }

      if (entry) {
        entry.cap = entry.cap.plus(p.amount);
        entry.reference = entry.reference ?? p.reference ?? undefined;
      } else {
        caps.set(method, {
          cap: new Decimal(p.amount),
          reference: p.reference ?? undefined,
          fixed: false,
        });
      }
    }

    const open: { method: RefundMethod; cap: Decimal; reference?: string }[] =
      [];

    for (const [method, entry] of caps) {
      const cap = entry.fixed
        ? entry.cap
        : entry.cap.minus(refundedBy.get(method) ?? 0);

      if (cap.gt(0)) {
        open.push({
          method,
          cap,
          reference: reference ?? entry.reference,
        });
      }
    }

    const capSum = open.reduce((s, e) => s.plus(e.cap), new Decimal(0));

    if (open.length === 0 || total.gt(capSum.plus(MATCH_MARGIN))) {
      throw new UnprocessableEntityException({
        code: 'POS_REFUND_TENDER_EXCEEDED',
        message:
          'The refund is more than the original payments can still give back.',
        refundable: capSum.toFixed(3),
      });
    }

    const amounts = open.map((e) =>
      open.length === 1
        ? total
        : total.mul(e.cap).div(capSum).toDecimalPlaces(3),
    );
    let biggest = 0;

    open.forEach((e, i) => {
      if (e.cap.gt(open[biggest].cap)) biggest = i;
    });

    /* rounding difference goes to the tender with the most room */
    amounts[biggest] = amounts[biggest].plus(
      total.minus(amounts.reduce((s, a) => s.plus(a), new Decimal(0))),
    );

    return open
      .map((e, i) => ({
        method: e.method,
        amount: amounts[i],
        reference: e.reference,
      }))
      .filter((l) => l.amount.gt(0))
      .sort((a, b) => (LEG_ORDER[a.method] ?? 9) - (LEG_ORDER[b.method] ?? 9));
  }

  /*
   * Refund to loyalty_points / gift_card: the money goes back to the first
   * payment of that method that still has an open amount (one payment per
   * refund - LOY keys its restore per refund). Credit lines: the settlement
   * key in the book of each branch that holds the liability; points whose lot
   * expired meanwhile are credited to loyalty_expired_income.
   */
  private async restoreTender(
    trx: Knex.Transaction,
    order: OrderRow,
    refund: RefundRow,
    total: Decimal,
    userId: string,
  ): Promise<TenderRestore> {
    const payment = await trx('pos_payments')
      .withSchema(APP)
      .where({ order_id: order.id, method: refund.method, status: 'completed' })
      .whereRaw('amount - restored_amount > 0')
      .orderBy('created_at')
      .forUpdate()
      .select<PaymentRow[]>('*')
      .first();

    if (!payment) {
      throw new UnprocessableEntityException({
        code: 'POS_REFUND_TENDER_NOT_FOUND',
        message:
          'The order was not paid with this method (or it is all refunded).',
      });
    }

    const left = new Decimal(payment.amount).minus(payment.restored_amount);

    if (total.gt(left.plus(MATCH_MARGIN))) {
      throw new UnprocessableEntityException({
        code: 'POS_REFUND_TENDER_EXCEEDED',
        message:
          'The refund is more than what this payment can still give back; refund the rest by another method.',
        refundable: left.toFixed(3),
      });
    }

    const take = Decimal.min(total, left);
    const description = `POS ${refund.refund_no}`;
    const credits: { key: MappingKey; branch_id: string; amount: Decimal }[] =
      [];
    let info: Record<string, unknown>;

    if (refund.method === 'loyalty_points') {
      const result = await this.loyalty.restoreRedemption(trx, {
        paymentId: payment.id,
        ratio: take.gte(left) ? '1' : take.div(left).toFixed(6),
        refundId: refund.id,
        userId,
        reason: `Refund ${refund.refund_no}`,
        idempotencyKey: `pos-refund:${refund.id}`,
      });

      for (const part of result.restored_parts) {
        credits.push({
          key: result.settlement_key,
          branch_id: part.branch_id,
          amount: new Decimal(part.amount),
        });
      }

      for (const part of result.forfeited_parts) {
        credits.push({
          key: 'loyalty_expired_income',
          branch_id: part.branch_id,
          amount: new Decimal(part.amount),
        });
      }

      info = {
        method: 'loyalty_points',
        restored_points: result.restored_points,
        forfeited_points: result.forfeited_points,
        restored_value: result.restored_value,
      };
    } else {
      const result = await this.loyalty.restoreGiftCardRedemption(trx, {
        paymentId: payment.id,
        amount: take.toFixed(4),
        refundId: refund.id,
        userId,
        reason: `Refund ${refund.refund_no}`,
      });

      if (!result) {
        throw new UnprocessableEntityException({
          code: 'POS_REFUND_TENDER_NOT_FOUND',
          message: 'The gift card payment could not be found to restore.',
        });
      }

      for (const part of result.parts) {
        credits.push({
          key: result.settlement_key,
          branch_id: part.branch_id,
          amount: new Decimal(part.amount),
        });
      }

      info = {
        method: 'gift_card',
        card_id: result.card_id,
        restored_amount: result.restored_amount,
        /* a blocked / expired card: the balance moved to this card (PIN shown once) */
        replacement_card: result.replacement_card,
      };
    }

    await trx('pos_payments')
      .withSchema(APP)
      .where({ id: payment.id })
      .update({
        restored_amount: new Decimal(payment.restored_amount)
          .plus(take)
          .toFixed(4),
      });

    /* the lines must add up to the refund: a rounding difference (whole points) goes on the first line */
    const credited = credits.reduce((s, c) => s.plus(c.amount), new Decimal(0));

    if (credits.length === 0) {
      credits.push({
        key: refund.method === 'gift_card' ? 'gift_cards' : 'loyalty_liability',
        branch_id: order.branch_id,
        amount: total,
      });
    } else {
      credits[0].amount = credits[0].amount.plus(total.minus(credited));
    }

    const lines: PostingLineInput[] = [];

    for (const c of credits) {
      lines.push({
        account_id: await this.mappings.resolveAccountId(
          c.key,
          c.branch_id,
          trx,
        ),
        branch_id: c.branch_id,
        credit: c.amount.toFixed(4),
        description,
      });
    }

    return { lines, info };
  }

  /* what is given back, line by line (net, tax and service charge) */
  private async shares(
    trx: Knex.Transaction,
    invoice: InvoiceRow,
    dto: CreateRefundDto,
  ): Promise<Share[]> {
    const snapshot = invoice.snapshot as { lines: SnapshotLine[] };
    const lines = snapshot.lines;
    const done = await trx('pos_refund_lines as rl')
      .withSchema(APP)
      .join('pos_refunds as r', 'r.id', 'rl.refund_id')
      .where('r.invoice_id', invoice.id)
      .where('r.status', 'completed')
      .groupBy('rl.order_line_id')
      .select<{ order_line_id: string; qty: string }[]>(
        'rl.order_line_id',
        trx.raw('SUM(rl.quantity)::text as qty'),
      );
    const refundedQty = new Map(done.map((d) => [d.order_line_id, d.qty]));
    const result: Share[] = [];

    const make = (line: SnapshotLine, ratio: Decimal): Share => {
      if (!line.tax) {
        throw new ConflictException({
          code: 'POS_INVOICE_SNAPSHOT_INVALID',
          message: 'The invoice line has no tax figures.',
        });
      }

      return {
        line_id: line.id,
        item_id: line.item_id,
        quantity: new Decimal(line.quantity).mul(ratio).toDecimalPlaces(4),
        net: new Decimal(line.tax.net_amount).mul(ratio).toDecimalPlaces(4),
        tax: new Decimal(line.tax.sales_tax_amount)
          .mul(ratio)
          .toDecimalPlaces(4),
        charge: new Decimal(line.tax.service_charge_amount)
          .mul(ratio)
          .toDecimalPlaces(4),
        special: new Decimal(line.tax.special_tax_amount ?? 0)
          .mul(ratio)
          .toDecimalPlaces(4),
      };
    };

    if (dto.lines) {
      const seen = new Set<string>();

      for (const item of dto.lines) {
        const line = lines.find((l) => l.id === item.line_id);

        if (!line || seen.has(item.line_id)) {
          throw new UnprocessableEntityException({
            code: 'POS_REFUND_LINE_INVALID',
            message: 'A refund line is not on the invoice (or is repeated).',
            line_id: item.line_id,
          });
        }

        seen.add(item.line_id);

        const left = new Decimal(line.quantity).minus(
          refundedQty.get(line.id) ?? 0,
        );

        if (new Decimal(item.quantity).gt(left.plus('0.0001'))) {
          throw new UnprocessableEntityException({
            code: 'REFUND_EXCEEDS_PAID_AMOUNT',
            message: 'More quantity than is left to refund on a line.',
            line_id: item.line_id,
            refundable_quantity: left.toFixed(4),
          });
        }

        result.push(make(line, new Decimal(item.quantity).div(line.quantity)));
      }

      return result;
    }

    const ratio = new Decimal(dto.amount ?? 0).div(invoice.grand_total);

    return lines.map((line) => make(line, ratio));
  }

  private total(shares: Share[], dto: CreateRefundDto): Decimal {
    const sum = shares.reduce(
      (s, x) => s.plus(x.net).plus(x.tax).plus(x.charge).plus(x.special),
      new Decimal(0),
    );

    if (dto.amount === undefined) return sum.toDecimalPlaces(3);

    /* an amount refund is exactly that amount: the last line absorbs rounding */
    const diff = new Decimal(dto.amount).minus(sum);

    if (shares.length > 0) {
      const last = shares[shares.length - 1];

      last.net = last.net.plus(diff);
    }

    return new Decimal(dto.amount);
  }

  /* Dr sales (by class / channel), sales tax, service charge; Cr the tender */
  private async post(
    trx: Knex.Transaction,
    order: OrderRow,
    refund: RefundRow,
    shares: Share[],
    user: AuthenticatedUserContext,
    tenderLines: PostingLineInput[] | null = null,
  ): Promise<string> {
    const book = order.branch_id;
    const account = (key: MappingKey) =>
      this.mappings.resolveAccountId(key, book, trx);
    const classes = await trx('pos_item_revenue_class')
      .withSchema(APP)
      .whereIn(
        'item_id',
        shares.map((s) => s.item_id),
      )
      .select<{ item_id: string; revenue_class: string }[]>(
        'item_id',
        'revenue_class',
      );
    const classOf = new Map(classes.map((c) => [c.item_id, c.revenue_class]));
    const debits = new Map<string, Decimal>();
    const add = (id: string, v: Decimal) => {
      if (v.isZero()) return;
      debits.set(id, (debits.get(id) ?? new Decimal(0)).plus(v));
    };

    for (const s of shares) {
      add(
        await account(
          salesKey(order.order_type, classOf.get(s.item_id) ?? 'food'),
        ),
        s.net,
      );
    }

    add(
      await account('service_charge'),
      shares.reduce((x, s) => x.plus(s.charge), new Decimal(0)),
    );

    const total = new Decimal(refund.amount);
    /* rounding is absorbed into vat_payable so the entry always balances */
    const others = [...debits.values()].reduce(
      (x, v) => x.plus(v),
      new Decimal(0),
    );
    add(await account('vat_payable'), total.minus(others));

    const tender = tenderLines
      ? null
      : await account(
          refund.method === 'on_account'
            ? 'accounts_receivable'
            : refund.method === 'credit'
              ? 'customer_deposits'
              : TENDER_ACCOUNT[refund.method],
        );
    const description = `POS ${refund.refund_no}`;
    const lines: PostingLineInput[] = [
      ...[...debits].map(([account_id, v]) => ({
        account_id,
        branch_id: book,
        debit: v.toFixed(4),
        description,
      })),
      ...(tenderLines ??
        (tender
          ? [
              {
                account_id: tender,
                branch_id: book,
                credit: total.toFixed(4),
                description,
              },
            ]
          : [])),
    ];
    const entry = await this.posting.postEntry(
      trx,
      {
        entry_date: refund.business_date,
        entry_type: 'sale',
        description,
        source_module: 'pos',
        source_event_id: refund.id,
        amounts_in: 'branch_currency',
        lines,
      },
      user.claims.sub,
    );

    return entry.id;
  }
}
