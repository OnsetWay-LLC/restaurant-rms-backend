import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { isValidDate } from '../../accounting/fiscal/fiscal-calendar';
import { SupplyLinksPolicyService } from '../../inventory/warehouse-supply-links/supply-links-policy.service';
import { PurchaseEventsService } from '../common/document-events.service';
import { PurchaseNumbersService } from '../common/document-numbers.service';
import { PurchaseSettingsService } from '../common/purchase-settings.service';
import { PurchaseTaxService } from '../common/purchase-tax.service';
import { MONEY_DP } from '../common/purchasing.constants';
import { PurchaseOrdersRepository } from '../orders/purchase-orders.repository';
import { PurchaseOrdersService } from '../orders/purchase-orders.service';

import type { CreateRfqDto } from './dto/create-rfq.dto';
import type { ListRfqsQueryDto } from './dto/list-rfqs-query.dto';
import type {
  AwardLinesDto,
  RecordRfqQuoteDto,
} from './dto/record-rfq-quote.dto';
import type { UpdateRfqDto } from './dto/update-rfq.dto';
import { RfqsRepository } from './rfqs.repository';
import type { QuoteLineInsert, RfqLineInsert } from './rfqs.repository';
import type {
  PaginatedRfqs,
  RfqComparison,
  RfqComparisonCell,
  RfqRow,
  RfqStatus,
  RfqView,
} from './rfqs.types';

const fmt = (value: Decimal): string => value.toFixed(MONEY_DP);

/*
 * Pure: an award needs a written justification when its total is above
 * the configured threshold (0 = never).
 */
export function requiresJustification(
  awardedTotal: Decimal.Value,
  threshold: Decimal.Value,
): boolean {
  const limit = new Decimal(threshold);

  return limit.gt(0) && new Decimal(awardedTotal).gt(limit);
}

/*
 * PUR — request for quotation: invite suppliers, record their quotes,
 * compare line by line, award one quote → a draft purchase order.
 */
@Injectable()
export class RfqsService {
  constructor(
    private readonly repository: RfqsRepository,
    private readonly orders: PurchaseOrdersService,
    private readonly orderRepository: PurchaseOrdersRepository,
    private readonly events: PurchaseEventsService,
    private readonly numbers: PurchaseNumbersService,
    private readonly tax: PurchaseTaxService,
    private readonly supplyLinks: SupplyLinksPolicyService,
    private readonly settings: PurchaseSettingsService,
  ) {}

  /* ------------------------------ queries ------------------------- */

  async list(
    query: ListRfqsQueryDto,
    scope: DataScope,
  ): Promise<PaginatedRfqs> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { items, total } = await this.repository.list(
      { ...query, page, limit },
      scope,
    );

    return { items, total, page, limit };
  }

  async get(id: string, scope: DataScope): Promise<RfqView> {
    const view = await this.requireView(id);

    assertBranchInScope(scope, view.branch_id);

    return this.detail(id);
  }

  /*
   * Per line: every supplier's price (the lowest is flagged); per
   * supplier: the net total and whether the quote covers every line.
   */
  async comparison(id: string, scope: DataScope): Promise<RfqComparison> {
    const view = await this.requireView(id);

    assertBranchInScope(scope, view.branch_id);

    const [lines, quotes, today] = await Promise.all([
      this.repository.findLineViews(id),
      this.repository.findQuotes(id),
      this.repository.today(),
    ]);

    const comparisonLines = lines.map((line) => {
      const qty = new Decimal(line.qty);
      const offers: RfqComparisonCell[] = [];

      for (const quote of quotes) {
        const quoted = quote.lines.find((q) => q.rfq_line_id === line.id);

        if (!quoted) continue;

        offers.push({
          supplier_id: quote.supplier_id,
          unit_price: fmt(new Decimal(quoted.unit_price)),
          line_net: fmt(qty.times(quoted.unit_price)),
          tax_group_code: quoted.tax_group_code,
          lead_time_days: quoted.lead_time_days,
          is_lowest: false,
        });
      }

      let lowest: RfqComparisonCell | null = null;

      for (const offer of offers) {
        if (!lowest || new Decimal(offer.unit_price).lt(lowest.unit_price)) {
          lowest = offer;
        }
      }

      if (lowest) {
        const min = new Decimal(lowest.unit_price);

        for (const offer of offers) {
          offer.is_lowest = new Decimal(offer.unit_price).eq(min);
        }
      }

      return {
        rfq_line_id: line.id,
        line_no: line.line_no,
        item_id: line.item_id,
        item_sku: line.item_sku,
        item_name: line.item_name,
        uom_code: line.uom_code,
        qty: fmt(qty),
        offers,
        lowest_supplier_id: lowest?.supplier_id ?? null,
      };
    });

    const suppliers = quotes.map((quote) => {
      const subtotal = lines.reduce((sum, line) => {
        const quoted = quote.lines.find((q) => q.rfq_line_id === line.id);

        return quoted
          ? sum.plus(new Decimal(line.qty).times(quoted.unit_price))
          : sum;
      }, new Decimal(0));

      return {
        supplier_id: quote.supplier_id,
        quote_id: quote.id,
        supplier_name: quote.supplier_name,
        valid_until: quote.valid_until,
        payment_terms_days: quote.payment_terms_days,
        subtotal: fmt(
          quote.lines.length === 0 ? new Decimal(quote.subtotal) : subtotal,
        ),
        lines_quoted: quote.lines.length,
        covers_all_lines: quote.lines.length >= lines.length,
        expired: quote.valid_until !== null && quote.valid_until < today,
      };
    });

    const eligible = suppliers
      .filter((s) => s.covers_all_lines && !s.expired)
      .sort((a, b) => new Decimal(a.subtotal).comparedTo(b.subtotal));

    return {
      rfq_id: view.id,
      rfq_number: view.rfq_number,
      status: view.status,
      lines: comparisonLines,
      suppliers,
      recommended_quote_id: eligible[0]?.quote_id ?? null,
    };
  }

  /* ------------------------------ draft --------------------------- */

  async create(
    dto: CreateRfqDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<RfqView> {
    const id = await this.repository.transaction(async (trx) => {
      const { warehouse, branchId } = await this.orders.resolveWarehouse(
        dto.warehouse_id,
        scope,
        trx,
      );

      await this.assertSuppliers(dto.supplier_ids, warehouse.id, trx);

      if (dto.source_request_id) {
        if (
          !(await this.repository.requestExists(dto.source_request_id, trx))
        ) {
          throw new NotFoundException({
            code: 'PURCHASE_REQUEST_NOT_FOUND',
            message: 'Purchase request was not found.',
          });
        }
      }

      this.assertDeadline(dto.deadline ?? null);

      const lines = await this.prepareLines(dto.lines);
      const row = await this.repository.insert(trx, {
        rfq_number: await this.numbers.next(trx, 'rfq'),
        branch_id: branchId,
        warehouse_id: warehouse.id,
        status: 'draft',
        deadline: dto.deadline ?? null,
        source_request_id: dto.source_request_id ?? null,
        notes: dto.notes?.trim() || null,
        created_by: actorUserId,
      });

      await this.repository.replaceLines(trx, row.id, lines);
      await this.repository.replaceSuppliers(trx, row.id, dto.supplier_ids);
      await this.events.log(trx, {
        type: 'rfq',
        id: row.id,
        event: 'created',
        to: 'draft',
        actorUserId,
      });

      return row.id;
    });

    return this.detail(id);
  }

  async update(
    id: string,
    dto: UpdateRfqDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<RfqView> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);

    await this.repository.transaction(async (trx) => {
      const rfq = await this.lockInStatus(trx, id, ['draft']);
      const data: Record<string, unknown> = { updated_by: actorUserId };
      let warehouseId = rfq.warehouse_id;

      if (dto.warehouse_id !== undefined) {
        const resolved = await this.orders.resolveWarehouse(
          dto.warehouse_id,
          scope,
          trx,
        );

        warehouseId = resolved.warehouse.id;
        data.warehouse_id = warehouseId;
        data.branch_id = resolved.branchId;
      }

      if (dto.deadline !== undefined) {
        this.assertDeadline(dto.deadline);
        data.deadline = dto.deadline;
      }

      if (dto.notes !== undefined) data.notes = dto.notes?.trim() || null;

      const supplierIds =
        dto.supplier_ids ?? (await this.repository.supplierIds(id, trx));

      await this.assertSuppliers(supplierIds, warehouseId, trx);
      await this.repository.update(trx, id, data);

      if (dto.supplier_ids) {
        await this.repository.replaceSuppliers(trx, id, dto.supplier_ids);
      }

      if (dto.lines) {
        await this.repository.replaceLines(
          trx,
          id,
          await this.prepareLines(dto.lines),
        );
      }

      await this.events.log(trx, {
        type: 'rfq',
        id,
        event: 'updated',
        actorUserId,
      });
    });

    return this.detail(id);
  }

  /* ------------------------------ workflow ------------------------ */

  async send(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<RfqView> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);

    await this.repository.transaction(async (trx) => {
      await this.lockInStatus(trx, id, ['draft']);

      if ((await this.repository.findLines(id, trx)).length === 0) {
        throw new UnprocessableEntityException({
          code: 'RFQ_HAS_NO_LINES',
          message: 'Add at least one line before sending.',
        });
      }

      if ((await this.repository.supplierIds(id, trx)).length === 0) {
        throw new UnprocessableEntityException({
          code: 'RFQ_HAS_NO_SUPPLIERS',
          message: 'Invite at least one supplier before sending.',
        });
      }

      await this.repository.update(trx, id, {
        status: 'sent',
        sent_at: new Date(),
      });
      await this.events.log(trx, {
        type: 'rfq',
        id,
        event: 'sent',
        from: 'draft',
        to: 'sent',
        actorUserId,
      });
    });

    return this.detail(id);
  }

  /*
   * Records (or replaces) the quote of one invited supplier. Every line
   * of the quote must be a line of this RFQ; the first quote moves the
   * RFQ to "quoted".
   */
  async recordQuote(
    id: string,
    dto: RecordRfqQuoteDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<RfqView> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);
    await this.recordQuoteCore(id, dto, actorUserId);

    return this.detail(id);
  }

  /*
   * Shared by the staff endpoint and the supplier's own response link
   * (actor is null there).
   */
  async recordQuoteCore(
    id: string,
    dto: RecordRfqQuoteDto,
    actorUserId: string | null,
  ): Promise<void> {
    await this.repository.transaction(async (trx) => {
      const rfq = await this.lockInStatus(trx, id, ['sent', 'quoted']);
      const invited = await this.repository.supplierIds(id, trx);

      if (!invited.includes(dto.supplier_id)) {
        throw new UnprocessableEntityException({
          code: 'SUPPLIER_NOT_INVITED',
          message: 'This supplier is not invited to the RFQ.',
        });
      }

      if (dto.valid_until !== undefined && !isValidDate(dto.valid_until)) {
        throw new UnprocessableEntityException({
          code: 'INVALID_DATE',
          message: 'valid_until must be a real date in YYYY-MM-DD format.',
        });
      }

      const inputLines = dto.lines ?? [];
      const attached = await this.repository.countAttachments(
        trx,
        id,
        dto.supplier_id,
      );

      if (inputLines.length === 0 && attached === 0) {
        throw new UnprocessableEntityException({
          code: 'RFQ_QUOTE_EMPTY',
          message: 'Send the prices (lines) or attach a file.',
        });
      }

      const rfqLines = await this.repository.findLines(id, trx);
      const byId = new Map(rfqLines.map((line) => [line.id, line]));
      const seen = new Set<string>();

      for (const [index, line] of inputLines.entries()) {
        if (!byId.has(line.rfq_line_id)) {
          throw new UnprocessableEntityException({
            code: 'RFQ_LINE_NOT_FOUND',
            message: 'rfq_line_id is not a line of this RFQ.',
            line_no: index + 1,
          });
        }

        if (seen.has(line.rfq_line_id)) {
          throw new UnprocessableEntityException({
            code: 'DUPLICATE_RFQ_LINE',
            message: 'A line is quoted twice.',
            line_no: index + 1,
          });
        }

        seen.add(line.rfq_line_id);
      }

      const today = await this.repository.today(trx);
      /*
       * A line without a tax group takes the supplier agreement's group,
       * else the restaurant's default purchase tax group.
       */
      const agreedGroups = await this.repository.findAgreedTaxGroups(
        trx,
        dto.supplier_id,
        [
          ...new Set(
            inputLines
              .filter((line) => !line.tax_group_code?.trim())
              .map(
                (line) =>
                  (byId.get(line.rfq_line_id) as { item_id: string }).item_id,
              ),
          ),
        ],
      );
      const defaultGroup = (await this.settings.get()).default_tax_group_code;
      const codes = inputLines.map((line) => {
        const given = line.tax_group_code?.trim();

        if (given) return given.toUpperCase();

        const itemId = (byId.get(line.rfq_line_id) as { item_id: string })
          .item_id;
        const fallback = agreedGroups.get(itemId) ?? defaultGroup;

        return fallback ? fallback.trim().toUpperCase() : null;
      });

      this.tax.requireCodes(codes);

      /* checks that the tax groups exist and have a rate */
      await this.tax.ratesFor(codes, rfq.branch_id, today);

      let quoteMode: 'lines' | 'file' | 'both' = 'file';

      if (inputLines.length > 0) {
        quoteMode = attached > 0 ? 'both' : 'lines';
      }

      let subtotal = new Decimal(0);
      const lines: QuoteLineInsert[] = inputLines.map((line, index) => {
        const rfqLine = byId.get(line.rfq_line_id) as { qty: string };

        subtotal = subtotal.plus(
          new Decimal(rfqLine.qty).times(line.unit_price),
        );

        return {
          rfq_line_id: line.rfq_line_id,
          unit_price: new Decimal(line.unit_price).toFixed(MONEY_DP),
          tax_group_code: codes[index],
          lead_time_days: line.lead_time_days ?? null,
        };
      });

      await this.repository.upsertQuote(
        trx,
        id,
        dto.supplier_id,
        {
          valid_until: dto.valid_until ?? null,
          payment_terms_days: dto.payment_terms_days ?? null,
          notes: dto.notes?.trim() || null,
          subtotal:
            inputLines.length > 0
              ? fmt(subtotal.toDecimalPlaces(MONEY_DP))
              : fmt(new Decimal(dto.total_amount ?? 0)),
          quote_mode: quoteMode,
          total_amount:
            dto.total_amount === undefined
              ? null
              : new Decimal(dto.total_amount).toFixed(MONEY_DP),
          created_by: actorUserId,
        },
        lines,
      );

      if (rfq.status === 'sent') {
        await this.repository.update(trx, id, { status: 'quoted' });
      }

      await this.events.log(trx, {
        type: 'rfq',
        id,
        event: 'quote_recorded',
        from: rfq.status,
        to: 'quoted',
        note: dto.supplier_id,
        actorUserId,
      });
    });
  }

  /*
   * Award one quote → a DRAFT purchase order with the quote's prices.
   */
  async award(
    id: string,
    quoteId: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<{ rfq: RfqView; order_id: string; po_number: string }> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);

    const order = await this.repository.transaction(async (trx) => {
      const rfq = await this.lockInStatus(trx, id, ['quoted']);

      if (!(await this.repository.quoteBelongsTo(trx, quoteId, id))) {
        throw new NotFoundException({
          code: 'QUOTE_NOT_FOUND',
          message: 'Quote was not found on this RFQ.',
        });
      }

      const [rfqLines, quotes, today] = await Promise.all([
        this.repository.findLines(id, trx),
        this.repository.findQuotes(id, trx),
        this.repository.today(trx),
      ]);
      const quote = quotes.find((q) => q.id === quoteId);

      if (!quote || quote.lines.length < rfqLines.length) {
        throw new UnprocessableEntityException({
          code: 'QUOTE_INCOMPLETE',
          message: 'The quote does not cover every line of the RFQ.',
        });
      }

      if (quote.valid_until !== null && quote.valid_until < today) {
        throw new UnprocessableEntityException({
          code: 'QUOTE_EXPIRED',
          message: `The quote expired on ${quote.valid_until}.`,
        });
      }

      const created = await this.orders.createFromQuote(
        trx,
        quoteId,
        actorUserId,
        scope,
      );

      await trx('pur_rfq_quote_lines')
        .withSchema('app')
        .where({ quote_id: quoteId })
        .update({ award_status: 'awarded', awarded_order_id: created.id });
      await this.repository.update(trx, id, {
        status: 'awarded',
        awarded_quote_id: quoteId,
        awarded_order_id: created.id,
        awarded_at: new Date(),
      });

      if (rfq.source_request_id) {
        await this.repository.markRequestConverted(
          trx,
          rfq.source_request_id,
          created.id,
        );
      }

      await this.events.log(trx, {
        type: 'rfq',
        id,
        event: 'awarded',
        from: 'quoted',
        to: 'awarded',
        note: created.po_number,
        actorUserId,
      });

      return created;
    });

    return {
      rfq: await this.detail(id),
      order_id: order.id,
      po_number: order.po_number,
    };
  }

  /*
   * FR-PUR-005 — per-line award: the winning quote of each line, one draft
   * order per supplier. The RFQ is "partially_awarded" until every line
   * with an open offer was awarded or closed as not awarded.
   */
  async awardLines(
    id: string,
    dto: AwardLinesDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<{
    rfq: RfqView;
    orders: { order_id: string; po_number: string; supplier_id: string }[];
  }> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);

    const settings = await this.settings.get();
    const created = await this.repository.transaction(async (trx) => {
      const rfq = await this.lockInStatus(trx, id, [
        'quoted',
        'partially_awarded',
      ]);
      const [rfqLines, quotes, today] = await Promise.all([
        this.repository.findLines(id, trx),
        this.repository.findQuotes(id, trx),
        this.repository.today(trx),
      ]);
      const awards = dto.awards ?? [];
      const notAwarded = dto.not_awarded ?? [];

      if (awards.length === 0 && notAwarded.length === 0) {
        throw new UnprocessableEntityException({
          code: 'NOTHING_TO_AWARD',
          message: 'Send at least one award or one not_awarded line.',
        });
      }

      const lineIds = new Set(rfqLines.map((l) => l.id));
      const touched = new Set<string>();
      const quoteById = new Map(quotes.map((q) => [q.id, q]));
      const perQuote = new Map<string, string[]>();
      let awardedNet = new Decimal(0);

      for (const award of awards) {
        const quote = quoteById.get(award.quote_id);
        const quoteLine = quote?.lines.find(
          (l) => l.rfq_line_id === award.rfq_line_id,
        );
        const rfqLine = rfqLines.find((l) => l.id === award.rfq_line_id);

        if (
          !lineIds.has(award.rfq_line_id) ||
          !quote ||
          !quoteLine ||
          !rfqLine
        ) {
          throw new UnprocessableEntityException({
            code: 'AWARD_LINE_INVALID',
            message: 'The quote does not offer this RFQ line.',
            rfq_line_id: award.rfq_line_id,
          });
        }

        if (touched.has(award.rfq_line_id)) {
          throw new UnprocessableEntityException({
            code: 'DUPLICATE_RFQ_LINE',
            message: 'A line is awarded twice.',
            rfq_line_id: award.rfq_line_id,
          });
        }

        if (quoteLine.award_status !== 'pending') {
          throw new ConflictException({
            code: 'LINE_ALREADY_DECIDED',
            message: 'This offer was already awarded or closed.',
            rfq_line_id: award.rfq_line_id,
          });
        }

        if (quote.valid_until !== null && quote.valid_until < today) {
          throw new UnprocessableEntityException({
            code: 'QUOTE_EXPIRED',
            message: `The quote of ${quote.supplier_name} expired on ${quote.valid_until}.`,
          });
        }

        touched.add(award.rfq_line_id);
        perQuote.set(award.quote_id, [
          ...(perQuote.get(award.quote_id) ?? []),
          award.rfq_line_id,
        ]);
        awardedNet = awardedNet.plus(
          new Decimal(rfqLine.qty).times(quoteLine.unit_price),
        );
      }

      for (const item of notAwarded) {
        if (!lineIds.has(item.rfq_line_id) || touched.has(item.rfq_line_id)) {
          throw new UnprocessableEntityException({
            code: 'AWARD_LINE_INVALID',
            message: 'A not_awarded line is not on the RFQ or is also awarded.',
            rfq_line_id: item.rfq_line_id,
          });
        }

        touched.add(item.rfq_line_id);
      }

      const justificationRequired = requiresJustification(
        awardedNet,
        settings.award_justification_threshold,
      );

      if (
        justificationRequired &&
        (dto.justification?.trim().length ?? 0) < 10
      ) {
        throw new UnprocessableEntityException({
          code: 'AWARD_JUSTIFICATION_REQUIRED',
          message: `Awards above ${settings.award_justification_threshold} need a justification note (at least 10 characters).`,
          awarded_total: fmt(awardedNet),
          threshold: settings.award_justification_threshold,
        });
      }

      const orders: {
        order_id: string;
        po_number: string;
        supplier_id: string;
      }[] = [];

      for (const [quoteId, rfqLineIds] of perQuote) {
        const order = await this.orders.createFromQuote(
          trx,
          quoteId,
          actorUserId,
          scope,
          rfqLineIds,
        );
        const quote = quoteById.get(quoteId);

        await trx('pur_rfq_quote_lines')
          .withSchema('app')
          .where({ quote_id: quoteId })
          .whereIn('rfq_line_id', rfqLineIds)
          .update({ award_status: 'awarded', awarded_order_id: order.id });
        /* the other suppliers' offers for an awarded line are closed */
        await trx('pur_rfq_quote_lines')
          .withSchema('app')
          .whereIn('rfq_line_id', rfqLineIds)
          .whereNot({ quote_id: quoteId })
          .where({ award_status: 'pending' })
          .update({
            award_status: 'not_awarded',
            award_note: 'A different offer was awarded.',
          });
        orders.push({
          order_id: order.id,
          po_number: order.po_number,
          supplier_id: quote?.supplier_id ?? '',
        });
      }

      for (const item of notAwarded) {
        await trx('pur_rfq_quote_lines')
          .withSchema('app')
          .where({ rfq_line_id: item.rfq_line_id, award_status: 'pending' })
          .update({
            award_status: 'not_awarded',
            award_note: item.note.trim(),
          });
      }

      const pending = await trx('pur_rfq_quote_lines as ql')
        .withSchema('app')
        .join('pur_rfq_quotes as q', 'q.id', 'ql.quote_id')
        .where('q.rfq_id', id)
        .where('ql.award_status', 'pending')
        .count<{ count: string }[]>({ count: '*' })
        .first();
      const done = Number(pending?.count ?? 0) === 0;
      const next = done ? 'awarded' : 'partially_awarded';
      const last = orders[orders.length - 1];

      await this.repository.update(trx, id, {
        status: next,
        awarded_at: done ? new Date() : null,
        award_justification: dto.justification?.trim() || null,
        ...(last ? { awarded_order_id: last.order_id } : {}),
      });

      if (done && rfq.source_request_id && orders.length > 0) {
        await this.repository.markRequestConverted(
          trx,
          rfq.source_request_id,
          orders[0].order_id,
        );
      }

      await this.events.log(trx, {
        type: 'rfq',
        id,
        event: done ? 'awarded' : 'partially_awarded',
        from: rfq.status,
        to: next,
        note: orders.map((o) => o.po_number).join(', ') || null,
        actorUserId,
      });

      return orders;
    });

    return { rfq: await this.detail(id), orders: created };
  }

  async cancel(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<RfqView> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);

    await this.repository.transaction(async (trx) => {
      const rfq = await this.lockInStatus(trx, id, ['draft', 'sent', 'quoted']);

      await this.repository.update(trx, id, {
        status: 'cancelled',
        cancelled_at: new Date(),
        cancelled_by: actorUserId,
        cancel_reason: reason.trim(),
      });
      await this.events.log(trx, {
        type: 'rfq',
        id,
        event: 'cancelled',
        from: rfq.status,
        to: 'cancelled',
        note: reason,
        actorUserId,
      });
    });

    return this.detail(id);
  }

  /* ------------------------------ internals ----------------------- */

  private assertDeadline(value: string | null): void {
    if (value !== null && !isValidDate(value)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE',
        message: 'deadline must be a real date in YYYY-MM-DD format.',
      });
    }
  }

  private async assertSuppliers(
    supplierIds: string[],
    warehouseId: string,
    db: Knex | Knex.Transaction,
  ): Promise<void> {
    for (const supplierId of supplierIds) {
      this.orders.assertSupplierUsable(
        await this.orderRepository.findSupplier(supplierId, db),
      );
      await this.supplyLinks.assertSupplierLink(supplierId, warehouseId, db);
    }
  }

  private async prepareLines(
    lines: { item_id: string; qty: number; uom_id: string; notes?: string }[],
  ): Promise<RfqLineInsert[]> {
    await this.orders.validateItemLines(lines);

    return lines.map((line, index) => ({
      line_no: index + 1,
      item_id: line.item_id,
      qty: new Decimal(line.qty).toFixed(MONEY_DP),
      uom_id: line.uom_id,
      notes: line.notes?.trim() || null,
    }));
  }

  private async requireView(id: string) {
    const view = await this.repository.findView(id);

    if (!view) {
      throw new NotFoundException({
        code: 'RFQ_NOT_FOUND',
        message: 'RFQ was not found.',
      });
    }

    return view;
  }

  private async lockInStatus(
    trx: Knex.Transaction,
    id: string,
    allowed: RfqStatus[],
  ): Promise<RfqRow> {
    const rfq = await this.repository.lockById(trx, id);

    if (!rfq) {
      throw new NotFoundException({
        code: 'RFQ_NOT_FOUND',
        message: 'RFQ was not found.',
      });
    }

    if (!allowed.includes(rfq.status)) {
      throw new ConflictException({
        code: 'INVALID_RFQ_STATUS',
        message: `The RFQ is ${rfq.status}; this action needs: ${allowed.join(', ')}.`,
        status: rfq.status,
        allowed,
      });
    }

    return rfq;
  }

  private async detail(id: string): Promise<RfqView> {
    const [view, suppliers, lines, quotes, events, attachments] =
      await Promise.all([
        this.requireView(id),
        this.repository.findSupplierViews(id),
        this.repository.findLineViews(id),
        this.repository.findQuotes(id),
        this.events.list('rfq', id),
        this.repository.findAttachments(id),
      ]);

    return {
      ...view,
      suppliers: suppliers.map((supplier) => ({
        ...supplier,
        attachments: attachments
          .filter((file) => file.supplier_id === supplier.supplier_id)
          .map((file) => ({
            id: file.id,
            file_name: file.file_name,
            size_bytes: file.size_bytes,
            content_type: file.content_type,
            uploaded_at: file.uploaded_at,
          })),
      })),
      lines,
      quotes,
      events,
    };
  }
}
