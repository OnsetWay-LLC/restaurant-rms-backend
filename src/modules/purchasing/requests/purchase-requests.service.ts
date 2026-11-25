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
import { BooksService } from '../../accounting/books/books.service';
import { isValidDate } from '../../accounting/fiscal/fiscal-calendar';
import { ApprovalsService } from '../../approvals/approvals.service';
import type {
  ApprovalActor,
  ApprovalDocument,
} from '../../approvals/approvals.types';
import { PurchaseEventsService } from '../common/document-events.service';
import { PurchaseNumbersService } from '../common/document-numbers.service';
import { MONEY_DP } from '../common/purchasing.constants';
import { PurchaseOrdersService } from '../orders/purchase-orders.service';

import type { ConvertPurchaseRequestDto } from './dto/convert-purchase-request.dto';
import type { CreatePurchaseRequestDto } from './dto/create-purchase-request.dto';
import type { ListPurchaseRequestsQueryDto } from './dto/list-purchase-requests-query.dto';
import type { UpdatePurchaseRequestDto } from './dto/update-purchase-request.dto';
import { PurchaseRequestsRepository } from './purchase-requests.repository';
import type {
  PaginatedPurchaseRequests,
  PurchaseRequestRow,
  PurchaseRequestStatus,
  PurchaseRequestView,
  RequestLineInsert,
} from './purchase-requests.types';

interface LineInput {
  item_id: string;
  qty: number | string;
  uom_id: string;
  notes?: string | null;
}

/*
 * Pure: the lines / quantities a conversion takes. Without a selection,
 * everything still open; with one, each quantity must be > 0 and at most
 * what is open on its line.
 */
export function pickConversionLines(
  requestLines: {
    id: string;
    line_no: number;
    qty: string;
    qty_converted: string;
  }[],
  selection: { request_line_id: string; qty: number | string }[] | undefined,
): { request_line_id: string; qty: Decimal }[] {
  const open = new Map(
    requestLines.map((line) => [
      line.id,
      {
        line_no: line.line_no,
        open: new Decimal(line.qty).minus(line.qty_converted),
      },
    ]),
  );
  const picked: { request_line_id: string; qty: Decimal }[] = [];

  if (!selection) {
    for (const [id, line] of open) {
      if (line.open.gt(0)) picked.push({ request_line_id: id, qty: line.open });
    }
  } else {
    const seen = new Set<string>();

    for (const item of selection) {
      const line = open.get(item.request_line_id);

      if (!line || seen.has(item.request_line_id)) {
        throw new UnprocessableEntityException({
          code: 'REQUEST_LINE_INVALID',
          message: 'A line does not belong to the request or appears twice.',
          request_line_id: item.request_line_id,
        });
      }

      seen.add(item.request_line_id);

      const qty = new Decimal(item.qty);

      if (qty.lte(0) || qty.gt(line.open)) {
        throw new UnprocessableEntityException({
          code: 'CONVERT_QTY_EXCEEDS_OPEN',
          message: `Line ${line.line_no}: only ${line.open.toFixed(4)} is still open.`,
          line_no: line.line_no,
          open: line.open.toFixed(4),
        });
      }

      picked.push({ request_line_id: item.request_line_id, qty });
    }
  }

  if (picked.length === 0) {
    throw new UnprocessableEntityException({
      code: 'NOTHING_TO_CONVERT',
      message: 'Every quantity of this request was already converted.',
    });
  }

  return picked;
}

/*
 * PUR — purchase requests: a branch asks for goods; once approved the
 * buyer turns it into a purchase order (or an RFQ).
 */
@Injectable()
export class PurchaseRequestsService {
  constructor(
    private readonly repository: PurchaseRequestsRepository,
    private readonly approvals: ApprovalsService,
    private readonly events: PurchaseEventsService,
    private readonly numbers: PurchaseNumbersService,
    private readonly orders: PurchaseOrdersService,
    private readonly books: BooksService,
  ) {}

  /* ------------------------------ queries ------------------------- */

  async list(
    query: ListPurchaseRequestsQueryDto,
    scope: DataScope,
  ): Promise<PaginatedPurchaseRequests> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const { items, total } = await this.repository.list(
      { ...query, page, limit },
      scope,
    );

    return { items, total, page, limit };
  }

  async get(id: string, scope: DataScope): Promise<PurchaseRequestView> {
    const view = await this.requireView(id);

    assertBranchInScope(scope, view.branch_id);

    return this.detail(id);
  }

  /* ------------------------------ draft --------------------------- */

  async create(
    dto: CreatePurchaseRequestDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseRequestView> {
    const id = await this.repository.transaction(async (trx) => {
      const place = await this.resolvePlace(
        trx,
        dto.warehouse_id ?? null,
        dto.branch_id ?? null,
        scope,
      );

      this.assertNeededBy(dto.needed_by ?? null);

      const lines = await this.prepareLines(dto.lines);
      const row = await this.repository.insert(trx, {
        request_number: await this.numbers.next(trx, 'request', place.branchId),
        branch_id: place.branchId,
        warehouse_id: place.warehouseId,
        status: 'draft',
        source: 'manual',
        needed_by: dto.needed_by ?? null,
        notes: dto.notes?.trim() || null,
        created_by: actorUserId,
      });

      await this.repository.replaceLines(trx, row.id, lines);
      await this.events.log(trx, {
        type: 'request',
        id: row.id,
        event: 'created',
        to: 'draft',
        actorUserId,
      });

      return row.id;
    });

    return this.detail(id);
  }

  /*
   * A draft request from an open reorder alert (BR-INV-14): the quantity
   * is the item's reorder quantity, or the shortage when none is set.
   */
  async createFromReorderAlert(
    alertId: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseRequestView> {
    const id = await this.repository.transaction(async (trx) => {
      const alert = await this.repository.findAlert(alertId, trx);

      if (!alert) {
        throw new NotFoundException({
          code: 'REORDER_ALERT_NOT_FOUND',
          message: 'Reorder alert was not found.',
        });
      }

      if (alert.status !== 'open') {
        throw new ConflictException({
          code: 'REORDER_ALERT_RESOLVED',
          message: 'This alert is already resolved.',
        });
      }

      const branchId =
        alert.branch_id ?? (await this.books.motherBranchId(trx));

      assertBranchInScope(scope, branchId);

      const existing = await this.repository.liveRequestForAlert(trx, alert.id);

      if (existing) {
        throw new ConflictException({
          code: 'ALERT_ALREADY_REQUESTED',
          message: `A purchase request (${existing}) already exists for this alert.`,
          request_number: existing,
        });
      }

      const shortage = Decimal.max(
        new Decimal(alert.reorder_level).minus(alert.current_qty),
        0,
      );
      const useReorderQty =
        alert.reorder_qty !== null && new Decimal(alert.reorder_qty).gt(0);
      const qty = useReorderQty
        ? new Decimal(alert.reorder_qty as string)
        : Decimal.max(shortage, new Decimal('0.0001'));
      const uomId = useReorderQty
        ? (alert.reorder_uom_id ?? alert.base_uom_id)
        : alert.base_uom_id;
      const lines = await this.prepareLines([
        {
          item_id: alert.item_id,
          qty: qty.toFixed(MONEY_DP),
          uom_id: uomId,
          notes: `Reorder alert: stock ${alert.current_qty}, level ${alert.reorder_level}`,
        },
      ]);
      const row = await this.repository.insert(trx, {
        request_number: await this.numbers.next(trx, 'request', branchId),
        branch_id: branchId,
        status: 'draft',
        source: 'reorder_alert',
        reorder_alert_id: alert.id,
        created_by: actorUserId,
      });

      await this.repository.replaceLines(trx, row.id, lines);
      await this.events.log(trx, {
        type: 'request',
        id: row.id,
        event: 'created',
        to: 'draft',
        note: 'From reorder alert',
        actorUserId,
      });

      return row.id;
    });

    return this.detail(id);
  }

  async update(
    id: string,
    dto: UpdatePurchaseRequestDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseRequestView> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);

    await this.repository.transaction(async (trx) => {
      const request = await this.lockInStatus(trx, id, ['draft']);
      const data: Record<string, unknown> = { updated_by: actorUserId };

      if (dto.warehouse_id !== undefined) {
        const place = await this.resolvePlace(
          trx,
          dto.warehouse_id,
          null,
          scope,
        );

        data.warehouse_id = place.warehouseId;
        data.branch_id = place.branchId;
      }

      if (dto.needed_by !== undefined) {
        this.assertNeededBy(dto.needed_by);
        data.needed_by = dto.needed_by;
      }

      if (dto.notes !== undefined) data.notes = dto.notes?.trim() || null;

      data.rejected_reason = null;

      await this.repository.update(trx, request.id, data);

      if (dto.lines) {
        await this.repository.replaceLines(
          trx,
          id,
          await this.prepareLines(dto.lines),
        );
      }

      await this.events.log(trx, {
        type: 'request',
        id,
        event: 'updated',
        actorUserId,
      });
    });

    return this.detail(id);
  }

  /* ------------------------------ workflow ------------------------ */

  async submit(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseRequestView> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);

    await this.repository.transaction(async (trx) => {
      await this.lockInStatus(trx, id, ['draft']);

      if ((await this.repository.findLines(id, trx)).length === 0) {
        throw new UnprocessableEntityException({
          code: 'REQUEST_HAS_NO_LINES',
          message: 'Add at least one line before submitting.',
        });
      }

      const resolved = await this.approvals.resolve(trx, 'pur_request');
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
        type: 'request',
        id,
        event: direct ? 'submitted_auto_approved' : 'submitted',
        from: 'draft',
        to: direct ? 'approved' : 'pending_approval',
        actorUserId,
      });
    });

    return this.detail(id);
  }

  async approve(
    id: string,
    actor: ApprovalActor,
    note: string | null,
  ): Promise<PurchaseRequestView> {
    await this.repository.transaction(async (trx) => {
      const request = await this.lockInStatus(trx, id, ['pending_approval']);
      const result = await this.approvals.sign(
        trx,
        this.approvalDocument(request),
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
        type: 'request',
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

  async reject(
    id: string,
    actor: ApprovalActor,
    reason: string,
  ): Promise<PurchaseRequestView> {
    await this.repository.transaction(async (trx) => {
      const request = await this.lockInStatus(trx, id, ['pending_approval']);

      await this.approvals.sign(
        trx,
        this.approvalDocument(request),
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
        type: 'request',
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

  async cancel(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseRequestView> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);

    await this.repository.transaction(async (trx) => {
      const request = await this.lockInStatus(trx, id, [
        'draft',
        'pending_approval',
        'approved',
        'partially_converted',
      ]);

      await this.repository.update(trx, id, {
        status: 'cancelled',
        cancelled_at: new Date(),
        cancelled_by: actorUserId,
        cancel_reason: reason.trim(),
      });
      await this.events.log(trx, {
        type: 'request',
        id,
        event: 'cancelled',
        from: request.status,
        to: 'cancelled',
        note: reason,
        actorUserId,
      });
    });

    return this.detail(id);
  }

  /*
   * approved → converted: a DRAFT purchase order for the chosen supplier.
   */
  async convert(
    id: string,
    dto: ConvertPurchaseRequestDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<{
    request: PurchaseRequestView;
    order_id: string;
    po_number: string;
  }> {
    const current = await this.requireView(id);

    assertBranchInScope(scope, current.branch_id);

    const order = await this.repository.transaction(async (trx) => {
      const request = await this.lockInStatus(trx, id, [
        'approved',
        'partially_converted',
      ]);
      const warehouseId = dto.warehouse_id ?? request.warehouse_id;

      if (!warehouseId) {
        throw new UnprocessableEntityException({
          code: 'WAREHOUSE_REQUIRED',
          message: 'Send warehouse_id: the request has no receiving warehouse.',
        });
      }

      /* FR-PUR-016 — what is still open on each line */
      const requestLines = (await trx('pur_purchase_request_lines')
        .withSchema('app')
        .select('id', 'line_no', 'qty', 'qty_converted')
        .where({ request_id: id })
        .forUpdate()) as {
        id: string;
        line_no: number;
        qty: string;
        qty_converted: string;
      }[];
      const picked = pickConversionLines(requestLines, dto.lines);

      const created = await this.orders.createFromRequest(
        trx,
        id,
        {
          supplier_id: dto.supplier_id,
          warehouse_id: warehouseId,
          expected_date: dto.expected_date ?? request.needed_by,
          payment_terms_days: dto.payment_terms_days,
          notes: dto.notes ?? request.notes,
          lines: picked.map((p) => ({
            request_line_id: p.request_line_id,
            qty: p.qty.toFixed(4),
          })),
        },
        actorUserId,
        scope,
      );

      for (const p of picked) {
        await trx.raw(
          `UPDATE app.pur_purchase_request_lines
              SET qty_converted = qty_converted + ?::numeric
            WHERE id = ?`,
          [p.qty.toFixed(4), p.request_line_id],
        );
        await trx('pur_request_conversions')
          .withSchema('app')
          .insert({
            request_line_id: p.request_line_id,
            order_id: created.id,
            qty: p.qty.toFixed(4),
          });
      }

      const after = (await trx('pur_purchase_request_lines')
        .withSchema('app')
        .select('qty', 'qty_converted')
        .where({ request_id: id })) as { qty: string; qty_converted: string }[];
      const fully = after.every((l) => new Decimal(l.qty_converted).gte(l.qty));
      const next = fully ? 'converted' : 'partially_converted';

      await this.repository.update(trx, id, {
        status: next,
        converted_order_id: created.id,
      });
      await this.events.log(trx, {
        type: 'request',
        id,
        event: fully ? 'converted' : 'partially_converted',
        from: request.status,
        to: next,
        note: created.po_number,
        actorUserId,
      });

      return created;
    });

    return {
      request: await this.detail(id),
      order_id: order.id,
      po_number: order.po_number,
    };
  }

  /* ------------------------------ internals ----------------------- */

  private async resolvePlace(
    trx: Knex.Transaction,
    warehouseId: string | null,
    branchId: string | null,
    scope: DataScope,
  ): Promise<{ warehouseId: string | null; branchId: string }> {
    if (warehouseId) {
      const resolved = await this.orders.resolveWarehouse(
        warehouseId,
        scope,
        trx,
      );

      return {
        warehouseId: resolved.warehouse.id,
        branchId: resolved.branchId,
      };
    }

    if (!branchId) {
      throw new UnprocessableEntityException({
        code: 'BRANCH_REQUIRED',
        message: 'Send warehouse_id or branch_id.',
      });
    }

    if (!(await this.repository.branchExists(branchId, trx))) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch was not found.',
      });
    }

    assertBranchInScope(scope, branchId);

    return { warehouseId: null, branchId };
  }

  private assertNeededBy(value: string | null): void {
    if (value !== null && !isValidDate(value)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE',
        message: 'needed_by must be a real date in YYYY-MM-DD format.',
      });
    }
  }

  private async prepareLines(lines: LineInput[]): Promise<RequestLineInsert[]> {
    await this.orders.validateItemLines(lines);

    return lines.map((line, index) => ({
      line_no: index + 1,
      item_id: line.item_id,
      qty: new Decimal(line.qty).toFixed(MONEY_DP),
      uom_id: line.uom_id,
      notes: line.notes?.trim() || null,
    }));
  }

  private approvalDocument(request: PurchaseRequestRow): ApprovalDocument {
    return {
      type: 'pur_request',
      id: request.id,
      number: request.request_number,
      branchId: request.branch_id,
      requesterIds: [request.created_by, request.submitted_by],
    };
  }

  private async requireView(id: string) {
    const view = await this.repository.findView(id);

    if (!view) {
      throw new NotFoundException({
        code: 'PURCHASE_REQUEST_NOT_FOUND',
        message: 'Purchase request was not found.',
      });
    }

    return view;
  }

  private async lockInStatus(
    trx: Knex.Transaction,
    id: string,
    allowed: PurchaseRequestStatus[],
  ): Promise<PurchaseRequestRow> {
    const request = await this.repository.lockById(trx, id);

    if (!request) {
      throw new NotFoundException({
        code: 'PURCHASE_REQUEST_NOT_FOUND',
        message: 'Purchase request was not found.',
      });
    }

    if (!allowed.includes(request.status)) {
      throw new ConflictException({
        code: 'INVALID_REQUEST_STATUS',
        message: `The request is ${request.status}; this action needs: ${allowed.join(', ')}.`,
        status: request.status,
        allowed,
      });
    }

    return request;
  }

  private async detail(id: string): Promise<PurchaseRequestView> {
    const [view, lines, events] = await Promise.all([
      this.requireView(id),
      this.repository.findLineViews(id),
      this.events.list('request', id),
    ]);
    const approval = await this.approvals.describe(
      this.repository.db,
      this.approvalDocument(view),
      view.status === 'pending_approval',
    );

    return { ...view, lines, approval, events };
  }
}
