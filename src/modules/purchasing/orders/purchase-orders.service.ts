import {
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { isValidDate } from '../../accounting/fiscal/fiscal-calendar';
import { BooksService } from '../../accounting/books/books.service';
import { ApprovalsService } from '../../approvals/approvals.service';
import type {
  ApprovalActor,
  ApprovalDocument,
} from '../../approvals/approvals.types';
import { SupplyLinksPolicyService } from '../../inventory/warehouse-supply-links/supply-links-policy.service';
import { UomConversionService } from '../../uom/uom-conversion.service';
import { PurchaseBarcodesService } from '../barcodes/purchase-barcodes.service';
import { PurchaseEventsService } from '../common/document-events.service';
import { PurchaseNumbersService } from '../common/document-numbers.service';
import { PurchaseSettingsService } from '../common/purchase-settings.service';
import { PurchaseTaxService } from '../common/purchase-tax.service';
import { MONEY_DP } from '../common/purchasing.constants';
import { SupplierItemsService } from '../supplier-items/supplier-items.service';
import type { AgreedPrice } from '../supplier-items/supplier-items.service';

import type { CreatePurchaseOrderDto } from './dto/create-purchase-order.dto';
import type { ListPurchaseOrdersQueryDto } from './dto/list-purchase-orders-query.dto';
import type { UpdatePurchaseOrderDto } from './dto/update-purchase-order.dto';
import { PurchaseOrdersRepository } from './purchase-orders.repository';
import type {
  ItemCheckRow,
  OrderLineInsert,
  WarehouseCheckRow,
} from './purchase-orders.repository';
import type {
  PaginatedPurchaseOrders,
  PurchaseOrderDraftInput,
  PurchaseOrderLineInput,
  PurchaseOrderProgress,
  PurchaseOrderRow,
  PurchaseOrderStatus,
  PurchaseOrderView,
} from './purchase-orders.types';

interface PreparedOrder {
  header: {
    supplier_id: string;
    warehouse_id: string;
    branch_id: string;
    order_date: string;
    expected_date: string | null;
    payment_terms_days: number;
    currency_code: string | null;
    supplier_reference: string | null;
    notes: string | null;
    subtotal: string;
    tax_total: string;
    total: string;
  };
  lines: OrderLineInsert[];
}

const fmt = (value: Decimal): string => value.toFixed(MONEY_DP);

/*
 * PUR — purchase orders. Prices are without tax; the tax comes from the
 * line's tax group. A draft is edited freely; approval follows the
 * owner's policy (APR, document type pur_order).
 */
@Injectable()
export class PurchaseOrdersService {
  constructor(
    private readonly repository: PurchaseOrdersRepository,
    private readonly approvals: ApprovalsService,
    private readonly events: PurchaseEventsService,
    private readonly numbers: PurchaseNumbersService,
    private readonly tax: PurchaseTaxService,
    private readonly settings: PurchaseSettingsService,
    private readonly supplyLinks: SupplyLinksPolicyService,
    private readonly uomConversion: UomConversionService,
    private readonly books: BooksService,
    private readonly supplierItems: SupplierItemsService,
    private readonly barcodes: PurchaseBarcodesService,
  ) {}

  /* ------------------------------ queries ------------------------- */

  async list(
    query: ListPurchaseOrdersQueryDto,
    scope: DataScope,
  ): Promise<PaginatedPurchaseOrders> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { items, total } = await this.repository.list(
      { ...query, page, limit },
      scope,
    );

    return { items, total, page, limit };
  }

  async get(id: string, scope: DataScope): Promise<PurchaseOrderView> {
    const view = await this.requireView(id);

    assertBranchInScope(scope, view.branch_id);

    return this.detail(id);
  }

  async progress(id: string, scope: DataScope): Promise<PurchaseOrderProgress> {
    const view = await this.requireView(id);

    assertBranchInScope(scope, view.branch_id);

    const lines = await this.repository.findLineViews(id);
    let ordered = new Decimal(0);
    let received = new Decimal(0);
    let invoiced = new Decimal(0);

    const rows = lines.map((line) => {
      const o = new Decimal(line.qty_ordered);
      const r = new Decimal(line.qty_received);
      const i = new Decimal(line.qty_invoiced);

      ordered = ordered.plus(o);
      received = received.plus(r);
      invoiced = invoiced.plus(i);

      return {
        line_no: line.line_no,
        line_id: line.id,
        item_id: line.item_id,
        item_sku: line.item_sku,
        item_name: line.item_name,
        uom_id: line.uom_id,
        uom_code: line.uom_code,
        qty_ordered: fmt(o),
        qty_received: fmt(r),
        qty_invoiced: fmt(i),
        qty_remaining_to_receive: fmt(Decimal.max(o.minus(r), 0)),
        qty_received_not_invoiced: fmt(Decimal.max(r.minus(i), 0)),
        percent_received: fmt(
          o.isZero() ? new Decimal(0) : r.times(100).div(o),
        ),
      };
    });

    return {
      order_id: view.id,
      po_number: view.po_number,
      status: view.status,
      lines: rows,
      totals: {
        qty_ordered: fmt(ordered),
        qty_received: fmt(received),
        qty_invoiced: fmt(invoiced),
        percent_received: fmt(
          ordered.isZero() ? new Decimal(0) : received.times(100).div(ordered),
        ),
      },
    };
  }

  /* ------------------------------ draft --------------------------- */

  async create(
    dto: CreatePurchaseOrderDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseOrderView> {
    /* X4: a line may carry a purchasing barcode instead of item_id / uom_id */
    await this.barcodes.resolveLines(dto.lines);

    const row = await this.repository.transaction((trx) =>
      this.createDraftWithin(trx, dto, actorUserId, scope),
    );

    return this.detail(row.id);
  }

  /*
   * Creates a DRAFT order inside the caller's transaction (used by the
   * request conversion and the RFQ award).
   */
  async createDraftWithin(
    trx: Knex.Transaction,
    input: PurchaseOrderDraftInput,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseOrderRow> {
    const prepared = await this.prepare(trx, input, scope);
    const number = await this.numbers.next(
      trx,
      'order',
      prepared.header.branch_id,
    );
    const row = await this.repository.insert(trx, {
      po_number: number,
      ...prepared.header,
      status: 'draft',
      source_request_id: input.source_request_id ?? null,
      source_rfq_id: input.source_rfq_id ?? null,
      created_by: actorUserId,
    });

    await this.repository.replaceLines(trx, row.id, prepared.lines);
    await this.events.log(trx, {
      type: 'order',
      id: row.id,
      event: 'created',
      to: 'draft',
      note: input.source_request_id
        ? 'From purchase request'
        : input.source_rfq_id
          ? 'From RFQ award'
          : null,
      actorUserId,
    });

    return row;
  }

  /*
   * A draft order from an approved request. The request lines become
   * order lines with price 0 — the buyer fills the prices before submit.
   */
  async createFromRequest(
    trx: Knex.Transaction,
    requestId: string,
    options: {
      supplier_id: string;
      warehouse_id: string;
      expected_date?: string | null;
      payment_terms_days?: number;
      notes?: string | null;
      /* FR-PUR-016 — only these lines / quantities (default: every line, full qty) */
      lines?: { request_line_id: string; qty: string }[];
    },
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseOrderRow> {
    const requestLines = (await trx('pur_purchase_request_lines')
      .withSchema('app')
      .select('id', 'item_id', 'qty', 'uom_id', 'notes')
      .where({ request_id: requestId })
      .orderBy('line_no', 'asc')) as {
      id: string;
      item_id: string;
      qty: string;
      uom_id: string;
      notes: string | null;
    }[];
    const wanted = options.lines
      ? new Map(options.lines.map((l) => [l.request_line_id, l.qty]))
      : undefined;
    const lines = requestLines
      .filter((line) => !wanted || wanted.has(line.id))
      .map((line) => ({ ...line, qty: wanted?.get(line.id) ?? line.qty }));

    return this.createDraftWithin(
      trx,
      {
        supplier_id: options.supplier_id,
        warehouse_id: options.warehouse_id,
        expected_date: options.expected_date ?? null,
        payment_terms_days: options.payment_terms_days,
        notes: options.notes ?? null,
        source_request_id: requestId,
        lines: (
          lines as {
            item_id: string;
            qty: string;
            uom_id: string;
            notes: string | null;
          }[]
        ).map((line) => ({
          item_id: line.item_id,
          uom_id: line.uom_id,
          qty: line.qty,
          unit_price: 0,
          notes: line.notes,
        })),
      },
      actorUserId,
      scope,
    );
  }

  /*
   * A draft order from a supplier's RFQ quote (prices and tax groups of
   * the quote).
   */
  async createFromQuote(
    trx: Knex.Transaction,
    quoteId: string,
    actorUserId: string,
    scope: DataScope,
    /* FR-PUR-005 — only these RFQ lines (per-line award); default: the whole quote */
    onlyRfqLineIds?: string[],
  ): Promise<PurchaseOrderRow> {
    const quote = await trx('pur_rfq_quotes as q')
      .withSchema('app')
      .join('pur_rfqs as r', 'r.id', 'q.rfq_id')
      .select(
        'q.supplier_id',
        'q.payment_terms_days',
        'r.id as rfq_id',
        'r.warehouse_id',
        'r.source_request_id',
      )
      .where('q.id', quoteId)
      .first<
        | {
            supplier_id: string;
            payment_terms_days: number | null;
            rfq_id: string;
            warehouse_id: string;
            source_request_id: string | null;
          }
        | undefined
      >();

    if (!quote) {
      throw new NotFoundException({
        code: 'QUOTE_NOT_FOUND',
        message: 'Quote was not found.',
      });
    }

    const linesQuery = trx('pur_rfq_quote_lines as ql')
      .withSchema('app')
      .join('pur_rfq_lines as rl', 'rl.id', 'ql.rfq_line_id')
      .select(
        'rl.item_id',
        'rl.uom_id',
        'rl.qty',
        'rl.notes',
        'ql.unit_price',
        'ql.tax_group_code',
      )
      .where('ql.quote_id', quoteId)
      .orderBy('rl.line_no', 'asc');

    if (onlyRfqLineIds)
      void linesQuery.whereIn('ql.rfq_line_id', onlyRfqLineIds);

    const lines = await linesQuery;

    return this.createDraftWithin(
      trx,
      {
        supplier_id: quote.supplier_id,
        warehouse_id: quote.warehouse_id,
        payment_terms_days: quote.payment_terms_days ?? undefined,
        source_rfq_id: quote.rfq_id,
        source_request_id: quote.source_request_id,
        lines: (
          lines as {
            item_id: string;
            uom_id: string;
            qty: string;
            notes: string | null;
            unit_price: string;
            tax_group_code: string | null;
          }[]
        ).map((line) => ({
          item_id: line.item_id,
          uom_id: line.uom_id,
          qty: line.qty,
          unit_price: line.unit_price,
          tax_group_code: line.tax_group_code,
          notes: line.notes,
        })),
      },
      actorUserId,
      scope,
    );
  }

  async update(
    id: string,
    dto: UpdatePurchaseOrderDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseOrderView> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);

    if (dto.lines) await this.barcodes.resolveLines(dto.lines);

    await this.repository.transaction(async (trx) => {
      const order = await this.lockInStatus(trx, id, ['draft']);
      const existing = await this.repository.findLines(id, trx);

      const input: PurchaseOrderDraftInput = {
        supplier_id: dto.supplier_id ?? order.supplier_id,
        warehouse_id: dto.warehouse_id ?? order.warehouse_id,
        order_date: dto.order_date ?? order.order_date,
        expected_date:
          dto.expected_date !== undefined
            ? dto.expected_date
            : order.expected_date,
        payment_terms_days: dto.payment_terms_days ?? order.payment_terms_days,
        supplier_reference:
          dto.supplier_reference !== undefined
            ? dto.supplier_reference
            : order.supplier_reference,
        notes: dto.notes !== undefined ? dto.notes : order.notes,
        lines:
          dto.lines ??
          existing.map((line) => ({
            item_id: line.item_id,
            uom_id: line.uom_id,
            qty: line.qty_ordered,
            unit_price: line.unit_price,
            tax_group_code: line.tax_group_code,
            notes: line.notes,
          })),
      };
      const prepared = await this.prepare(trx, input, scope);

      await this.repository.update(trx, id, {
        ...prepared.header,
        rejected_reason: null,
        updated_by: actorUserId,
      });
      await this.repository.replaceLines(trx, id, prepared.lines);
      await this.events.log(trx, {
        type: 'order',
        id,
        event: 'updated',
        actorUserId,
      });
    });

    return this.detail(id);
  }

  /* ------------------------------ workflow ------------------------ */

  /*
   * draft → pending_approval, or straight to approved when the owner
   * says no approval is needed.
   */
  async submit(
    id: string,
    actorUserId: string,
    scope: DataScope,
    confirmBelowMoq = false,
  ): Promise<PurchaseOrderView> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);

    await this.repository.transaction(async (trx) => {
      const order = await this.lockInStatus(trx, id, ['draft']);
      const lines = await this.repository.findLines(id, trx);

      if (lines.length === 0) {
        throw new UnprocessableEntityException({
          code: 'ORDER_HAS_NO_LINES',
          message: 'Add at least one line before submitting.',
        });
      }

      const unpriced = lines.find((line) =>
        new Decimal(line.unit_price).lte(0),
      );

      if (unpriced) {
        throw new UnprocessableEntityException({
          code: 'ORDER_PRICE_REQUIRED',
          message: `Line ${unpriced.line_no} has no price.`,
          line_no: unpriced.line_no,
        });
      }

      for (const line of lines) {
        const agreed = await this.supplierItems.resolve(
          trx,
          order.supplier_id,
          line.item_id,
          line.uom_id,
          order.order_date,
          line.qty_ordered,
        );

        /* FR-PUR-002 — a warning the buyer may confirm (not a hard stop) */
        if (
          agreed?.below_min_order_qty &&
          !agreed.expired &&
          !confirmBelowMoq
        ) {
          throw new UnprocessableEntityException({
            code: 'BELOW_MIN_ORDER_QTY',
            message: `Line ${line.line_no} is below the supplier's minimum order quantity (${agreed.min_order_qty}). Send confirm_below_moq=true to continue.`,
            line_no: line.line_no,
            min_order_qty: agreed.min_order_qty,
          });
        }
      }

      const untaxed = lines.find((line) => !line.tax_group_code);

      if (untaxed) {
        throw new UnprocessableEntityException({
          code: 'TAX_GROUP_REQUIRED',
          message: `Line ${untaxed.line_no} has no tax group (use the exempt group when there is no tax).`,
          line_no: untaxed.line_no,
        });
      }

      const supplier = await this.repository.findSupplier(
        order.supplier_id,
        trx,
      );

      this.assertSupplierUsable(supplier);

      const resolved = await this.approvals.resolve(trx, 'pur_order');
      const direct = resolved.mode === 'none';
      const now = new Date();

      await this.repository.update(trx, id, {
        status: direct ? 'approved' : 'pending_approval',
        submitted_at: now,
        submitted_by: actorUserId,
        approved_at: direct ? now : null,
        rejected_reason: null,
      });
      await this.events.log(trx, {
        type: 'order',
        id,
        event: direct ? 'submitted_auto_approved' : 'submitted',
        from: 'draft',
        to: direct ? 'approved' : 'pending_approval',
        actorUserId,
      });
    });

    return this.detail(id);
  }

  /*
   * APR — the click is the signature. The last level makes the order
   * approved.
   */
  async approve(
    id: string,
    actor: ApprovalActor,
    note: string | null,
  ): Promise<PurchaseOrderView> {
    await this.repository.transaction(async (trx) => {
      const order = await this.lockInStatus(trx, id, ['pending_approval']);
      const result = await this.approvals.sign(
        trx,
        this.approvalDocument(order),
        actor,
        'approved',
        note,
        { forbidSelfInPermissionMode: true },
      );

      if (result.is_final) {
        await this.repository.update(trx, id, {
          status: 'approved',
          approved_at: new Date(),
        });
      }

      await this.events.log(trx, {
        type: 'order',
        id,
        event: result.is_final ? 'approved' : 'approved_level',
        from: 'pending_approval',
        to: result.is_final ? 'approved' : 'pending_approval',
        note:
          `Level ${result.level_no}/${result.total_levels}` +
          (note ? ` — ${note}` : ''),
        actorUserId: actor.userId,
      });
    });

    return this.detail(id);
  }

  /*
   * APR — back to draft with the reason; a new round on the next submit.
   */
  async reject(
    id: string,
    actor: ApprovalActor,
    reason: string,
  ): Promise<PurchaseOrderView> {
    await this.repository.transaction(async (trx) => {
      const order = await this.lockInStatus(trx, id, ['pending_approval']);

      await this.approvals.sign(
        trx,
        this.approvalDocument(order),
        actor,
        'rejected',
        reason,
        { forbidSelfInPermissionMode: true },
      );
      await this.repository.update(trx, id, {
        status: 'draft',
        rejected_reason: reason.trim(),
        submitted_at: null,
        submitted_by: null,
      });
      await this.events.log(trx, {
        type: 'order',
        id,
        event: 'rejected',
        from: 'pending_approval',
        to: 'draft',
        note: reason,
        actorUserId: actor.userId,
      });
    });

    return this.detail(id);
  }

  /* approved → sent (handed to the supplier) */
  async send(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseOrderView> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);

    await this.repository.transaction(async (trx) => {
      await this.lockInStatus(trx, id, ['approved']);
      await this.repository.update(trx, id, {
        status: 'sent',
        sent_at: new Date(),
        sent_by: actorUserId,
      });
      await this.events.log(trx, {
        type: 'order',
        id,
        event: 'sent',
        from: 'approved',
        to: 'sent',
        actorUserId,
      });
    });

    return this.detail(id);
  }

  /*
   * Only while nothing was received and no live receipt / invoice exists.
   */
  async cancel(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseOrderView> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);

    await this.repository.transaction(async (trx) => {
      const order = await this.lockInStatus(trx, id, [
        'draft',
        'pending_approval',
        'approved',
        'sent',
      ]);
      const lines = await this.repository.findLines(id, trx);

      if (lines.some((line) => new Decimal(line.qty_received).gt(0))) {
        throw new ConflictException({
          code: 'ORDER_HAS_RECEIPTS',
          message:
            'Goods were already received on this order: close it instead.',
        });
      }

      if ((await this.repository.countLiveReceipts(trx, id)) > 0) {
        throw new ConflictException({
          code: 'ORDER_HAS_RECEIPTS',
          message: 'The order has a goods receipt: cancel or reverse it first.',
        });
      }

      if ((await this.repository.countLiveInvoices(trx, id)) > 0) {
        throw new ConflictException({
          code: 'ORDER_HAS_INVOICES',
          message:
            'The order has a supplier invoice: cancel or reverse it first.',
        });
      }

      await this.repository.update(trx, id, {
        status: 'cancelled',
        cancelled_at: new Date(),
        cancelled_by: actorUserId,
        cancel_reason: reason.trim(),
      });
      await this.events.log(trx, {
        type: 'order',
        id,
        event: 'cancelled',
        from: order.status,
        to: 'cancelled',
        note: reason,
        actorUserId,
      });
    });

    return this.detail(id);
  }

  /*
   * BR-PUR-02 — a change to an approved / sent order is a NEW revision
   * "<number>-R<n>" (draft, goes through approval again); the previous
   * one becomes "superseded". Not allowed once goods were received or
   * an invoice exists (cancel / close those first).
   */
  async revise(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseOrderView> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);

    const newId = await this.repository.transaction(async (trx) => {
      const order = await this.lockInStatus(trx, id, ['approved', 'sent']);
      const lines = await this.repository.findLines(id, trx);

      if (
        lines.some((line) => new Decimal(line.qty_received).gt(0)) ||
        (await this.repository.countLiveReceipts(trx, id)) > 0
      ) {
        throw new ConflictException({
          code: 'ORDER_HAS_RECEIPTS',
          message:
            'Goods were already received on this order: it cannot be revised.',
        });
      }

      if ((await this.repository.countLiveInvoices(trx, id)) > 0) {
        throw new ConflictException({
          code: 'ORDER_HAS_INVOICES',
          message: 'The order has a supplier invoice: it cannot be revised.',
        });
      }

      const revisionNo = order.revision_no + 1;
      const base = order.po_number.replace(/-R\d+$/, '');
      const created = await this.repository.insert(trx, {
        po_number: `${base}-R${revisionNo}`,
        supplier_id: order.supplier_id,
        branch_id: order.branch_id,
        warehouse_id: order.warehouse_id,
        status: 'draft',
        order_date: order.order_date,
        expected_date: order.expected_date,
        payment_terms_days: order.payment_terms_days,
        currency_code: order.currency_code,
        subtotal: order.subtotal,
        tax_total: order.tax_total,
        total: order.total,
        source_request_id: order.source_request_id,
        source_rfq_id: order.source_rfq_id,
        supplier_reference: order.supplier_reference,
        notes: order.notes,
        revision_no: revisionNo,
        revision_of_id: order.id,
        revision_reason: reason.trim(),
        created_by: actorUserId,
      });

      await this.repository.replaceLines(
        trx,
        created.id,
        lines.map((line) => ({
          line_no: line.line_no,
          item_id: line.item_id,
          uom_id: line.uom_id,
          qty_ordered: line.qty_ordered,
          qty_received: '0',
          qty_invoiced: '0',
          unit_price: line.unit_price,
          tax_group_code: line.tax_group_code,
          tax_rate: line.tax_rate,
          net_amount: line.net_amount,
          tax_amount: line.tax_amount,
          line_total: line.line_total,
          notes: line.notes,
        })) as never,
      );
      await this.repository.update(trx, id, {
        status: 'superseded',
        superseded_by_id: created.id,
      });
      await this.events.log(trx, {
        type: 'order',
        id,
        event: 'superseded',
        from: order.status,
        to: 'superseded',
        note: created.po_number,
        actorUserId,
      });
      await this.events.log(trx, {
        type: 'order',
        id: created.id,
        event: 'created',
        to: 'draft',
        note: `Revision of ${order.po_number}: ${reason.trim()}`,
        actorUserId,
      });

      return created.id;
    });

    return this.detail(newId);
  }

  /* partially_received / received → closed (short delivery accepted) */
  async close(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseOrderView> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);

    await this.repository.transaction(async (trx) => {
      const order = await this.lockInStatus(trx, id, [
        'partially_received',
        'received',
      ]);

      await this.repository.update(trx, id, {
        status: 'closed',
        closed_at: new Date(),
        closed_by: actorUserId,
        close_reason: reason.trim(),
      });
      await this.events.log(trx, {
        type: 'order',
        id,
        event: 'closed',
        from: order.status,
        to: 'closed',
        note: reason,
        actorUserId,
      });
    });

    return this.detail(id);
  }

  /* ------------------------------ shared validation --------------- */

  /*
   * Items exist and are active; the unit converts to the item's base
   * unit. Used by the request and RFQ services too.
   */
  async validateItemLines(
    lines: { item_id: string; uom_id: string; qty: number | string }[],
  ): Promise<Map<string, ItemCheckRow>> {
    const items = new Map<string, ItemCheckRow>();

    for (const [index, line] of lines.entries()) {
      const lineNo = index + 1;

      if (!new Decimal(line.qty).gt(0)) {
        throw new UnprocessableEntityException({
          code: 'INVALID_QTY',
          message: 'qty must be greater than zero.',
          line_no: lineNo,
        });
      }

      let item = items.get(line.item_id);

      if (!item) {
        item = await this.repository.findItem(line.item_id);

        if (!item || item.status !== 'active') {
          throw new UnprocessableEntityException({
            code: 'ITEM_NOT_FOUND_OR_INACTIVE',
            message: 'Item not found or inactive.',
            line_no: lineNo,
          });
        }

        items.set(item.id, item);
      }

      await this.assertUom(item, line.uom_id, lineNo);
    }

    return items;
  }

  /*
   * The receiving warehouse and the book (branch) of the document: a
   * restaurant-level warehouse belongs to the mother.
   */
  async resolveWarehouse(
    warehouseId: string,
    scope: DataScope,
    db?: Knex | Knex.Transaction,
  ): Promise<{ warehouse: WarehouseCheckRow; branchId: string }> {
    const warehouse = await this.repository.findWarehouse(warehouseId, db);

    if (!warehouse) {
      throw new NotFoundException({
        code: 'WAREHOUSE_NOT_FOUND',
        message: 'Warehouse not found.',
      });
    }

    if (warehouse.archived_at) {
      throw new UnprocessableEntityException({
        code: 'WAREHOUSE_ARCHIVED',
        message: 'The warehouse is archived.',
      });
    }

    if (warehouse.is_system) {
      throw new UnprocessableEntityException({
        code: 'SYSTEM_WAREHOUSE_LOCKED',
        message: 'System warehouses cannot receive purchases.',
      });
    }

    if (warehouse.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'WAREHOUSE_NOT_ACTIVE',
        message: 'The warehouse is not active (frozen).',
      });
    }

    const branchId =
      warehouse.branch_id ?? (await this.books.motherBranchId(db));

    assertBranchInScope(scope, branchId);

    return { warehouse, branchId };
  }

  assertSupplierUsable(
    supplier: { status: string; name?: string } | undefined,
  ): void {
    if (!supplier) {
      throw new NotFoundException({
        code: 'SUPPLIER_NOT_FOUND',
        message: 'Supplier not found.',
      });
    }

    if (supplier.status === 'blacklisted') {
      throw new UnprocessableEntityException({
        code: 'SUPPLIER_BLACKLISTED',
        message: 'This supplier is blacklisted.',
      });
    }

    if (supplier.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'SUPPLIER_NOT_ACTIVE',
        message: 'This supplier is not active.',
      });
    }
  }

  /* ------------------------------ internals ----------------------- */

  private async prepare(
    db: Knex | Knex.Transaction,
    input: PurchaseOrderDraftInput,
    scope: DataScope,
  ): Promise<PreparedOrder> {
    const supplier = await this.repository.findSupplier(input.supplier_id, db);

    this.assertSupplierUsable(supplier);

    const { warehouse, branchId } = await this.resolveWarehouse(
      input.warehouse_id,
      scope,
      db,
    );

    await this.supplyLinks.assertSupplierLink(
      input.supplier_id,
      warehouse.id,
      db,
    );

    const orderDate = input.order_date ?? (await this.repository.today(db));

    if (!isValidDate(orderDate)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE',
        message: 'order_date must be a real date in YYYY-MM-DD format.',
      });
    }

    const expected = input.expected_date ?? null;

    if (expected !== null) {
      if (!isValidDate(expected) || expected < orderDate) {
        throw new UnprocessableEntityException({
          code: 'INVALID_EXPECTED_DATE',
          message: 'expected_date must be a valid date on or after order_date.',
        });
      }
    }

    if (!input.lines || input.lines.length === 0) {
      throw new UnprocessableEntityException({
        code: 'ORDER_HAS_NO_LINES',
        message: 'Add at least one line.',
      });
    }

    await this.validateItemLines(input.lines);

    /*
     * BR-PUR-01 — a line without a price (or without a tax group) takes
     * the supplier's agreed price / tax group for that item and unit.
     */
    const lineInputs: (PurchaseOrderLineInput & {
      unit_price: number | string;
    })[] = [];
    const agreedInfo: { agreed: AgreedPrice | null; filled: boolean }[] = [];

    for (const [lineIndex, line] of input.lines.entries()) {
      const priceMissing =
        line.unit_price === undefined ||
        line.unit_price === null ||
        new Decimal(line.unit_price).isZero();
      const taxMissing = !line.tax_group_code?.trim();
      const agreed = await this.supplierItems.resolve(
        db,
        input.supplier_id,
        line.item_id,
        line.uom_id,
        orderDate,
      );

      /*
       * FR-PUR-002 — the agreement of this item has ended: the buyer must
       * confirm the old price explicitly before it is used.
       */
      if (
        priceMissing &&
        agreed?.expired &&
        agreed.agreed_price &&
        !line.confirm_expired_price &&
        !input.source_request_id
      ) {
        throw new UnprocessableEntityException({
          code: 'AGREED_PRICE_EXPIRED',
          message: `Line ${lineIndex + 1}: the agreed price ended on ${agreed.valid_to ?? ''}. Send confirm_expired_price=true to use it anyway.`,
          line_no: lineIndex + 1,
          agreed_price: agreed.agreed_price,
          valid_to: agreed.valid_to,
        });
      }

      /* an expired price is never filled without the buyer's confirmation */
      const filled = Boolean(
        priceMissing &&
        agreed?.agreed_price &&
        (!agreed.expired || line.confirm_expired_price),
      );

      agreedInfo.push({ agreed, filled });
      lineInputs.push({
        ...line,
        unit_price: filled
          ? (agreed?.agreed_price ?? 0)
          : (line.unit_price ?? 0),
        tax_group_code: taxMissing
          ? (agreed?.tax_group_code ?? line.tax_group_code)
          : line.tax_group_code,
      });
    }

    const codes = lineInputs.map((line) =>
      line.tax_group_code?.trim()
        ? line.tax_group_code.trim().toUpperCase()
        : null,
    );

    /*
     * An unpriced placeholder line (from a request conversion) may still
     * lack a tax group; submit enforces both. A priced line needs one now.
     */
    this.tax.requireCodes(
      codes.map((code, index) =>
        new Decimal(lineInputs[index].unit_price).gt(0)
          ? code
          : (code ?? 'DEFERRED'),
      ),
    );

    const rates = await this.tax.ratesFor(codes, branchId, orderDate);
    const settings = await this.settings.get();
    const lines: OrderLineInsert[] = [];
    let subtotal = new Decimal(0);
    let taxTotal = new Decimal(0);

    for (const [index, line] of lineInputs.entries()) {
      const price = new Decimal(line.unit_price);

      if (price.isNegative()) {
        throw new UnprocessableEntityException({
          code: 'INVALID_PRICE',
          message: 'unit_price cannot be negative.',
          line_no: index + 1,
        });
      }

      const code = codes[index];
      const rate = code ? (rates.get(code) ?? new Decimal(0)) : new Decimal(0);
      const computed = this.tax.line(line.qty, price, rate);

      subtotal = subtotal.plus(computed.net);
      taxTotal = taxTotal.plus(computed.tax);
      lines.push({
        line_no: index + 1,
        item_id: line.item_id,
        uom_id: line.uom_id,
        qty_ordered: new Decimal(line.qty).toFixed(MONEY_DP),
        unit_price: price.toFixed(MONEY_DP),
        tax_group_code: code,
        tax_rate: rate.toFixed(MONEY_DP),
        net_amount: fmt(computed.net),
        tax_amount: fmt(computed.tax),
        line_total: fmt(computed.total),
        notes: line.notes?.trim() || null,
        ...this.agreementFields(agreedInfo[index], price),
      });
    }

    return {
      header: {
        supplier_id: input.supplier_id,
        warehouse_id: warehouse.id,
        branch_id: branchId,
        order_date: orderDate,
        expected_date: expected,
        payment_terms_days:
          input.payment_terms_days ??
          supplier?.payment_terms_days ??
          settings.default_payment_terms_days,
        currency_code: await this.repository.branchCurrency(branchId, db),
        supplier_reference: input.supplier_reference?.trim() || null,
        notes: input.notes?.trim() || null,
        subtotal: fmt(subtotal),
        tax_total: fmt(taxTotal),
        total: fmt(subtotal.plus(taxTotal)),
      },
      lines,
    };
  }

  /*
   * BR-PUR-01 — what the supplier agreement said and how far the line
   * price is from it (a manual change is kept as a difference).
   */
  private agreementFields(
    info: { agreed: AgreedPrice | null; filled: boolean } | undefined,
    price: Decimal,
  ): Pick<
    OrderLineInsert,
    'supplier_item_id' | 'agreed_price' | 'price_diff' | 'price_source'
  > {
    const agreed = info?.agreed ?? null;

    if (!agreed || !agreed.agreed_price || price.isZero()) {
      return {
        supplier_item_id: null,
        agreed_price: null,
        price_diff: null,
        price_source: null,
      };
    }

    const diff = price.minus(agreed.agreed_price);

    return {
      supplier_item_id: agreed.supplier_item_id,
      agreed_price: new Decimal(agreed.agreed_price).toFixed(MONEY_DP),
      price_diff: diff.toFixed(MONEY_DP),
      price_source: diff.isZero()
        ? agreed.expired
          ? 'agreed_expired'
          : 'agreed'
        : 'manual',
    };
  }

  private async assertUom(
    item: ItemCheckRow,
    uomId: string,
    lineNo: number,
  ): Promise<void> {
    if (uomId === item.base_uom_id) return;

    try {
      await this.uomConversion.convert({
        item_id: item.id,
        from_unit_id: uomId,
        to_unit_id: item.base_uom_id,
        qty: 1,
      });
    } catch (error) {
      if (error instanceof HttpException) {
        throw new UnprocessableEntityException({
          code: 'INCOMPATIBLE_UOM',
          message: 'The unit cannot be converted to the item base unit.',
          line_no: lineNo,
        });
      }

      throw error;
    }
  }

  private approvalDocument(order: PurchaseOrderRow): ApprovalDocument {
    return {
      type: 'pur_order',
      id: order.id,
      number: order.po_number,
      branchId: order.branch_id,
      requesterIds: [order.created_by, order.submitted_by],
    };
  }

  private async requireView(id: string) {
    const view = await this.repository.findView(id);

    if (!view) {
      throw new NotFoundException({
        code: 'PURCHASE_ORDER_NOT_FOUND',
        message: 'Purchase order was not found.',
      });
    }

    return view;
  }

  private async lockInStatus(
    trx: Knex.Transaction,
    id: string,
    allowed: PurchaseOrderStatus[],
  ): Promise<PurchaseOrderRow> {
    const order = await this.repository.lockById(trx, id);

    if (!order) {
      throw new NotFoundException({
        code: 'PURCHASE_ORDER_NOT_FOUND',
        message: 'Purchase order was not found.',
      });
    }

    if (!allowed.includes(order.status)) {
      throw new ConflictException({
        code: 'INVALID_ORDER_STATUS',
        message: `The order is ${order.status}; this action needs: ${allowed.join(', ')}.`,
        status: order.status,
        allowed,
      });
    }

    return order;
  }

  private async detail(id: string): Promise<PurchaseOrderView> {
    const [view, lines, events] = await Promise.all([
      this.requireView(id),
      this.repository.findLineViews(id),
      this.events.list('order', id),
    ]);
    const approval = await this.approvals.describe(
      this.repository.db,
      this.approvalDocument(view),
      view.status === 'pending_approval',
    );

    return { ...view, lines, approval, events };
  }
}
