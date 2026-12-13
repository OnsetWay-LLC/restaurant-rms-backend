import { randomUUID } from 'node:crypto';

import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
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
import { LoyaltyService } from '../../loyalty/points/loyalty.service';
import {
  assertBranchCanIssue,
  findBranchLegalIdentity,
} from '../../organization/ext/tax-identities/branch-legal-identity';
import type { ComputeTaxDto } from '../../tax/dto/compute.dto';
import { TaxEngineService } from '../../tax/tax-engine.service';
import type { ComputeResult } from '../../tax/tax-engine.types';

import type { ListInvoicesQueryDto } from './dto/payment.dto';
import { OrderEventsService } from './order-events.service';
import { trackerTokenOf } from '../qr/qr-tracker-token';

import { PosPromotionsService } from './pos-promotions.service';
import type {
  InvoiceRow,
  OrderLineModifierRow,
  OrderLineRow,
  OrderRow,
  PaymentRow,
} from './orders.types';

const APP = 'app';
/* B6: a payment matches the bill within 0.010 */
export const MATCH_MARGIN = new Decimal('0.010');

/* the sale entries belong to the POS source module */
const SOURCE_MODULE = 'pos';

export const TENDER_ACCOUNT: Record<string, MappingKey> = {
  cash: 'cash_drawer',
  card: 'card_clearing',
  wallet: 'wallet_clearing',
  bank_transfer: 'cash_main',
  cheque: 'cheques_under_collection',
  on_account: 'accounts_receivable',
  credit: 'customer_deposits',
  /* the real key (and branch) of these two comes from LOY in payment.settlement */
  loyalty_points: 'loyalty_liability',
  gift_card: 'gift_cards',
};

const DISCOUNT_ACCOUNT: Record<string, MappingKey> = {
  manual: 'discount_promotions',
  promotion: 'discount_promotions',
  vip_auto: 'discount_promotions',
  comp: 'discount_hospitality',
};

export function salesKey(orderType: string, cls: string): MappingKey {
  const dineIn = orderType === 'dine_in' || orderType === 'qr_order';

  if (cls === 'beverage') {
    return dineIn
      ? 'sales_beverage_dine_in'
      : 'sales_beverage_takeaway_delivery';
  }

  if (orderType === 'delivery') return 'sales_food_delivery';

  return dineIn ? 'sales_food_dine_in' : 'sales_food_takeaway';
}

interface Quote {
  lines: OrderLineRow[];
  result: ComputeResult;
}

/*
 * Invoices: the bill figures, the gap-free branch/year number (A3) and the
 * sale journal entry. Everything here runs inside the caller's transaction,
 * so a failure leaves no invoice number and no entry behind.
 */
@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly taxEngine: TaxEngineService,
    private readonly posting: PostingService,
    private readonly mappings: MappingsService,
    private readonly events: OrderEventsService,
    private readonly crmStats: CrmStatsService,
    private readonly loyalty: LoyaltyService,
    private readonly promos: PosPromotionsService,
    private readonly einvoice: EinvoiceService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private request(
    order: OrderRow,
    lines: OrderLineRow[],
    withDiscount: boolean,
  ) {
    return {
      branch_id: order.branch_id,
      channel: order.order_type,
      lines: lines.map((line) => ({
        line_no: line.line_no,
        item_id: line.item_id,
        quantity: Number(line.quantity),
        unit_price: new Decimal(line.unit_price)
          .plus(line.modifiers_total)
          .toDecimalPlaces(3)
          .toNumber(),
        discount_amount: withDiscount ? Number(line.discount_amount) : 0,
      })),
    } as ComputeTaxDto;
  }

  /* the bill as it stands now (no tax log entry) */
  async quote(
    q: Knex | Knex.Transaction,
    order: OrderRow,
    userId: string,
  ): Promise<Quote> {
    const lines = await q('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: order.id, status: 'active' })
      .orderBy('line_no')
      .select<OrderLineRow[]>('*');

    if (lines.length === 0) {
      throw new UnprocessableEntityException({
        code: 'POS_ORDER_EMPTY',
        message: 'The order has no items.',
      });
    }

    const result = await this.taxEngine.compute(
      this.request(order, lines, true),
      userId,
      { preview: true },
    );

    return { lines, result };
  }

  private async revenueClasses(
    trx: Knex.Transaction,
    itemIds: string[],
  ): Promise<Map<string, string>> {
    const rows = await trx('pos_item_revenue_class')
      .withSchema(APP)
      .whereIn('item_id', itemIds)
      .select<{ item_id: string; revenue_class: string }[]>(
        'item_id',
        'revenue_class',
      );

    return new Map(rows.map((r) => [r.item_id, r.revenue_class]));
  }

  async issue(
    trx: Knex.Transaction,
    order: OrderRow,
    payments: PaymentRow[],
    user: AuthenticatedUserContext,
  ): Promise<InvoiceRow> {
    const userId = user.claims.sub;
    const invoiceId = randomUUID();

    /* O1 (BR-ORG-20): a franchise branch needs its own active tax identity */
    await assertBranchCanIssue(trx, order.branch_id, order.business_date);

    const lines = await trx('pos_order_lines')
      .withSchema(APP)
      .where({ order_id: order.id, status: 'active' })
      .orderBy('line_no')
      .select<OrderLineRow[]>('*');
    const modifiers = await trx('pos_order_line_modifiers')
      .withSchema(APP)
      .whereIn(
        'line_id',
        lines.map((l) => l.id),
      )
      .select<OrderLineModifierRow[]>('*');
    const before = await this.taxEngine.compute(
      this.request(order, lines, false),
      userId,
      { preview: true },
    );
    const final = await this.taxEngine.compute(
      {
        ...this.request(order, lines, true),
        source_document_type: 'pos_invoice',
        source_document_id: invoiceId,
      },
      userId,
    );
    const payable = new Decimal(
      order.payable_total ?? final.totals.grand_total,
    );

    if (
      new Decimal(final.totals.grand_total)
        .minus(payable)
        .abs()
        .gt(MATCH_MARGIN)
    ) {
      throw new ConflictException({
        code: 'POS_TOTAL_CHANGED',
        message: 'The bill changed after the first payment (tax rates).',
        payable: payable.toFixed(3),
        now: final.totals.grand_total,
      });
    }

    const branch = await trx('branches')
      .withSchema(APP)
      .where({ id: order.branch_id })
      .select<{ code: string }[]>('code')
      .first();
    const year = Number(order.business_date.slice(0, 4));
    const counter = await trx.raw<{ rows: { last_no: number }[] }>(
      `INSERT INTO ${APP}.pos_invoice_counters (branch_id, invoice_year, last_no)
       VALUES (?, ?, 1)
       ON CONFLICT (branch_id, invoice_year)
       DO UPDATE SET last_no = ${APP}.pos_invoice_counters.last_no + 1
       RETURNING last_no`,
      [order.branch_id, year],
    );
    const seq = counter.rows[0].last_no;
    const invoiceNo = `${branch?.code ?? 'BR'}-${year}-${String(seq).padStart(6, '0')}`;
    const tipTotal = payments.reduce(
      (sum, p) => sum.plus(p.tip_amount),
      new Decimal(0),
    );
    const discountTotal = lines.reduce(
      (sum, l) => sum.plus(l.discount_amount),
      new Decimal(0),
    );
    /* C7: the receipt prints this as the "follow your order" QR */
    const trackerToken = await trackerTokenOf(
      trx,
      order.id,
      order.table_id ? undefined : { branchId: order.branch_id },
    );
    const snapshot = {
      order: {
        id: order.id,
        daily_no: order.daily_no,
        order_type: order.order_type,
        table_id: order.table_id,
        customer_id: order.customer_id,
        tracker_token: trackerToken,
      },
      lines: lines.map((line) => ({
        ...line,
        modifiers: modifiers.filter((m) => m.line_id === line.id),
        tax: final.lines.find((l) => l.line_no === line.line_no) ?? null,
      })),
      tax: { totals: final.totals, breakdown: final.breakdown },
      payments: payments.map((p) => ({
        id: p.id,
        method: p.method,
        amount: p.amount,
        tip_amount: p.tip_amount,
        reference: p.reference,
      })),
    };

    const [invoice] = await trx('pos_invoices')
      .withSchema(APP)
      .insert({
        id: invoiceId,
        order_id: order.id,
        branch_id: order.branch_id,
        invoice_year: year,
        invoice_seq: seq,
        invoice_no: invoiceNo,
        business_date: order.business_date,
        issued_by: userId,
        currency_code: order.currency_code,
        customer_id: order.customer_id,
        subtotal: final.totals.subtotal,
        discount_total: discountTotal.toFixed(4),
        service_charge: final.totals.service_charge,
        special_tax: final.totals.special_tax,
        sales_tax: final.totals.sales_tax,
        tip_total: tipTotal.toFixed(4),
        rounding_adjustment: final.rounding_adjustment,
        grand_total: final.totals.grand_total,
        tax_calculation_log_id: final.calculation_log_id,
        snapshot: JSON.stringify(snapshot),
      })
      .returning<InvoiceRow[]>('*');

    const entryId = await this.postSale(
      trx,
      order,
      invoice,
      lines,
      before,
      final,
      payments,
      user,
    );

    await trx('pos_invoices')
      .withSchema(APP)
      .where({ id: invoice.id })
      .update({ journal_entry_id: entryId });
    /* PRM: final posting of the promotions (no-op when the freeze already did it) */
    await this.promos.commit(trx, order.id, userId, true);

    await trx('pos_orders').withSchema(APP).where({ id: order.id }).update({
      status: 'paid',
      paid_at: new Date(),
      invoice_id: invoice.id,
      locked_by: null,
      lock_expires_at: null,
    });
    /* the table is free for the next guests once it is cleaned */
    if (order.table_id) {
      await trx('tbl_tables')
        .withSchema(APP)
        .where({ id: order.table_id })
        .update({ status: 'cleaning', updated_at: new Date() });
    }

    await this.crmStats.afterPaid(
      trx,
      {
        id: order.id,
        branch_id: order.branch_id,
        customer_id: order.customer_id,
        order_type: order.order_type,
        guests: order.guests ?? null,
        created_at: order.created_at,
      },
      new Decimal(final.totals.grand_total),
    );

    /* LOY: points earned by this invoice, same transaction (own savepoint, fail-open) */
    const earned = await this.earnPoints(trx, order.id, invoice.id, userId);

    await this.events.append(trx, order.id, 'invoice_issued', userId, {
      points_earned: earned,
      invoice_id: invoice.id,
      invoice_no: invoiceNo,
      grand_total: final.totals.grand_total,
      journal_entry_id: entryId,
    });

    return { ...invoice, journal_entry_id: entryId };
  }

  /*
   * The earn runs in a savepoint: a loyalty problem (accounts not mapped ...)
   * is logged and written to the order trail, and the sale still completes.
   */
  private async earnPoints(
    trx: Knex.Transaction,
    orderId: string,
    invoiceId: string,
    userId: string,
  ): Promise<number | null> {
    try {
      const res = await trx.transaction((sp) =>
        this.loyalty.earnForInvoice(sp, { invoiceId, userId }),
      );

      return res.earned;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      this.logger.error(
        `Loyalty earn failed for invoice ${invoiceId}: ${message}`,
      );
      await this.events.append(trx, orderId, 'loyalty_earn_failed', userId, {
        invoice_id: invoiceId,
        message,
      });

      return null;
    }
  }

  /*
   * Dr every tender (+ tips) and the discounts; Cr sales before discount by
   * class and channel, service charge, sales tax and tips payable. A
   * difference inside the 0.010 margin goes to cash over / short.
   */
  private async postSale(
    trx: Knex.Transaction,
    order: OrderRow,
    invoice: InvoiceRow,
    lines: OrderLineRow[],
    before: ComputeResult,
    final: ComputeResult,
    payments: PaymentRow[],
    user: AuthenticatedUserContext,
  ): Promise<string> {
    const book = order.branch_id;
    const account = (key: MappingKey) =>
      this.mappings.resolveAccountId(key, book, trx);
    const classes = await this.revenueClasses(
      trx,
      lines.map((l) => l.item_id),
    );
    const sources = await trx('pos_order_discount_lines as dl')
      .withSchema(APP)
      .join('pos_order_discounts as d', 'd.id', 'dl.discount_id')
      .whereIn(
        'dl.line_id',
        lines.map((l) => l.id),
      )
      .where('d.status', 'active')
      .select<{ line_id: string; source: string; amount: string }[]>(
        'dl.line_id',
        'd.source',
        'dl.amount',
      );
    const debits = new Map<string, Decimal>();
    const credits = new Map<string, Decimal>();
    const add = (m: Map<string, Decimal>, id: string, v: Decimal) => {
      if (v.isZero()) return;
      m.set(id, (m.get(id) ?? new Decimal(0)).plus(v));
    };

    for (const line of lines) {
      const pre = before.lines.find((l) => l.line_no === line.line_no);
      const post = final.lines.find((l) => l.line_no === line.line_no);

      if (!pre || !post) continue;

      const gross = new Decimal(pre.net_amount);
      const disc = gross.minus(post.net_amount);
      const sales = await account(
        salesKey(order.order_type, classes.get(line.item_id) ?? 'food'),
      );

      add(credits, sales, gross);

      if (disc.gt(0)) {
        const mine = sources.filter((s) => s.line_id === line.id);
        const total = mine.reduce((s, x) => s.plus(x.amount), new Decimal(0));
        let given = new Decimal(0);

        for (let index = 0; index < mine.length; index += 1) {
          const s = mine[index];
          const part =
            index === mine.length - 1
              ? disc.minus(given)
              : disc.mul(s.amount).div(total).toDecimalPlaces(4);

          given = given.plus(part);
          add(
            debits,
            await account(DISCOUNT_ACCOUNT[s.source] ?? 'discount_promotions'),
            part,
          );
        }

        if (mine.length === 0) {
          add(debits, await account('discount_promotions'), disc);
        }
      }
    }

    /* the 2-decimal rounding of the bill goes with the sales tax */
    const salesSide = [...credits.values()]
      .reduce((sum, v) => sum.plus(v), new Decimal(0))
      .minus(
        [...debits.values()].reduce((sum, v) => sum.plus(v), new Decimal(0)),
      );
    const vat = new Decimal(final.totals.sales_tax);
    const charge = new Decimal(final.totals.service_charge);
    const rounding = new Decimal(final.totals.grand_total)
      .minus(salesSide)
      .minus(vat)
      .minus(charge);

    add(credits, await account('vat_payable'), vat.plus(rounding));
    add(
      credits,
      await account('service_charge'),
      new Decimal(final.totals.service_charge),
    );

    let tips = new Decimal(0);
    /* wallet money was received by the branch that took the top-up; its
       liability is released in that branch's book and the engine settles
       the two branches through the mother. */
    const walletDebits: PostingLineInput[] = [];
    let walletTotal = new Decimal(0);

    for (const payment of payments) {
      /*
       * LOY tenders: the liability is released in the book of each branch
       * that holds it (parts[]), on the key LOY returned (loyalty_liability /
       * loyalty_rewards_cost / gift_cards); the engine settles between books.
       */
      if (
        payment.method === 'loyalty_points' ||
        payment.method === 'gift_card'
      ) {
        const tender = payment.settlement;
        const key = tender?.settlement_key ?? TENDER_ACCOUNT[payment.method];
        const parts =
          tender && tender.parts.length > 0
            ? tender.parts
            : [{ branch_id: book, amount: payment.amount }];

        for (const part of parts) {
          const v = new Decimal(part.amount);

          walletTotal = walletTotal.plus(v);
          walletDebits.push({
            account_id: await this.mappings.resolveAccountId(
              key,
              part.branch_id,
              trx,
            ),
            branch_id: part.branch_id,
            debit: v.toFixed(4),
            description: `POS ${invoice.invoice_no} ${payment.method}`,
          });
        }

        continue;
      }

      if (payment.method === 'credit') {
        const parts = payment.wallet_funding ?? [
          { branch_id: book, amount: payment.amount },
        ];
        const depositAccount = await account('customer_deposits');

        for (const part of parts) {
          const v = new Decimal(part.amount);

          walletTotal = walletTotal.plus(v);
          walletDebits.push({
            account_id: depositAccount,
            branch_id: part.branch_id,
            debit: v.toFixed(4),
            description: `POS ${invoice.invoice_no} wallet`,
          });
        }

        continue;
      }

      const key = TENDER_ACCOUNT[payment.method];

      if (!key) {
        throw new UnprocessableEntityException({
          code: 'POS_PAYMENT_METHOD_NOT_READY',
          message: `${payment.method} cannot be posted yet.`,
        });
      }

      add(
        debits,
        await account(key),
        new Decimal(payment.amount).plus(payment.tip_amount),
      );
      tips = tips.plus(payment.tip_amount);
    }

    add(credits, await account('tips_payable'), tips);

    const totalDebit = [...debits.values()].reduce(
      (s, v) => s.plus(v),
      walletTotal,
    );
    const totalCredit = [...credits.values()].reduce(
      (s, v) => s.plus(v),
      new Decimal(0),
    );
    const plug = totalCredit.minus(totalDebit);

    if (plug.abs().gt(MATCH_MARGIN.plus('0.002'))) {
      throw new ConflictException({
        code: 'POS_JOURNAL_UNBALANCED',
        message: 'The sale does not balance with its payments.',
        difference: plug.toFixed(4),
      });
    }

    if (plug.gt(0)) add(debits, await account('cash_short'), plug);
    if (plug.lt(0)) add(credits, await account('cash_over'), plug.abs());

    const description = `POS ${invoice.invoice_no}`;
    const entryLines: PostingLineInput[] = [
      ...[...debits].map(([account_id, v]) => ({
        account_id,
        branch_id: book,
        debit: v.toFixed(4),
        description,
      })),
      ...walletDebits,
      ...[...credits].map(([account_id, v]) => ({
        account_id,
        branch_id: book,
        credit: v.toFixed(4),
        description,
      })),
    ];
    const entry = await this.posting.postEntry(
      trx,
      {
        entry_date: order.business_date,
        entry_type: 'sale',
        description,
        source_module: SOURCE_MODULE,
        source_event_id: invoice.id,
        amounts_in: 'branch_currency',
        lines: entryLines,
      },
      user.claims.sub,
    );

    return entry.id;
  }

  /* ---------- read ---------- */

  async getForOrder(
    orderId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    const invoice = await this.db()('pos_invoices')
      .withSchema(APP)
      .where({ order_id: orderId })
      .select<InvoiceRow[]>('*')
      .first();

    if (!invoice) {
      throw new NotFoundException({
        code: 'POS_INVOICE_NOT_FOUND',
        message: 'This order has no invoice yet.',
      });
    }

    return this.withEinvoice(this.checked(invoice, user, scope));
  }

  async get(id: string, user: AuthenticatedUserContext, scope: DataScope) {
    const invoice = await this.db()('pos_invoices')
      .withSchema(APP)
      .where({ id })
      .select<InvoiceRow[]>('*')
      .first();

    if (!invoice) {
      throw new NotFoundException({
        code: 'POS_INVOICE_NOT_FOUND',
        message: 'Invoice was not found.',
      });
    }

    return this.withEinvoice(this.checked(invoice, user, scope));
  }

  /*
   * EIN: the QR for the printed invoice. A placeholder (is_placeholder true,
   * text PENDING-EINV|...) until the authority accepts it. Never fails the read.
   */
  async withEinvoice(invoice: InvoiceRow) {
    /* C23: "tax included" flag and the rate lines come from the tax calculation of the invoice */
    const taxLog = invoice.tax_calculation_log_id
      ? await this.db()('tax_calculation_log')
          .withSchema(APP)
          .where({ id: invoice.tax_calculation_log_id })
          .select<
            {
              breakdown: unknown;
              price_includes_tax: string | null;
            }[]
          >(
            'breakdown',
            this.db().raw(
              "response_payload->>'price_includes_tax' as price_includes_tax",
            ),
          )
          .first()
      : undefined;
    const taxBreakdown = Array.isArray(taxLog?.breakdown)
      ? (taxLog.breakdown as Record<string, unknown>[]).map((b) => ({
          tax_type: b.tax_type,
          rate: b.rate,
          base: b.base,
          amount: b.amount,
        }))
      : [];

    return {
      ...invoice,
      price_includes_tax:
        taxLog?.price_includes_tax === null ||
        taxLog?.price_includes_tax === undefined
          ? null
          : taxLog.price_includes_tax === 'true',
      tax_breakdown: taxBreakdown,
      /* O1: the legal entity of the BRANCH that issued the invoice */
      seller: await findBranchLegalIdentity(
        this.db(),
        invoice.branch_id,
        invoice.business_date,
      ),
      einvoice: await this.einvoice.viewFor('pos_invoice', invoice.id),
    };
  }

  private checked(
    invoice: InvoiceRow,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): InvoiceRow {
    assertBranchInScope(scope, invoice.branch_id);

    if (
      !hasPermissionForBranch(
        user.authorization.assignments,
        'pos.invoice.view',
        invoice.branch_id,
      )
    ) {
      throw new ForbiddenException({
        code: 'PERMISSION_DENIED',
        message: 'You cannot view invoices in this branch.',
      });
    }

    return invoice;
  }

  async list(query: ListInvoicesQueryDto, scope: DataScope) {
    const q = this.db()('pos_invoices')
      .withSchema(APP)
      .orderBy('issued_at', 'desc')
      .limit(query.limit ?? 50);

    applyBranchScope(q, 'branch_id', scope);

    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
      void q.where('branch_id', query.branch_id);
    }

    if (query.business_date) void q.where('business_date', query.business_date);

    const rows = await q.select<InvoiceRow[]>(
      'id',
      'order_id',
      'invoice_no',
      'business_date',
      'issued_at',
      'currency_code',
      'grand_total',
      'tip_total',
      'status',
      'journal_entry_id',
    );

    return { items: rows };
  }

  /* B4: current class of the given items (default food) */
  async revenueClassesOf(
    itemIds: string[],
  ): Promise<{ item_id: string; revenue_class: string }[]> {
    const rows = await this.db()('pos_item_revenue_class')
      .withSchema(APP)
      .whereIn('item_id', itemIds)
      .select<{ item_id: string; revenue_class: string }[]>(
        'item_id',
        'revenue_class',
      );
    const known = new Map(rows.map((r) => [r.item_id, r.revenue_class]));

    return itemIds.map((id) => ({
      item_id: id,
      revenue_class: known.get(id) ?? 'food',
    }));
  }

  /* temporary home of the food / beverage class until the menu has it */
  async setRevenueClass(itemId: string, cls: 'food' | 'beverage') {
    const item = await this.db()('mnu_items')
      .withSchema(APP)
      .where({ id: itemId })
      .select<{ id: string }[]>('id')
      .first();

    if (!item) {
      throw new NotFoundException({
        code: 'MENU_ITEM_NOT_FOUND',
        message: 'Menu item was not found.',
      });
    }

    await this.db().raw(
      `INSERT INTO ${APP}.pos_item_revenue_class (item_id, revenue_class)
       VALUES (?, ?)
       ON CONFLICT (item_id) DO UPDATE SET revenue_class = EXCLUDED.revenue_class`,
      [itemId, cls],
    );

    return { item_id: itemId, revenue_class: cls };
  }
}
