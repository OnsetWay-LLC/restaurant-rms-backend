import { randomUUID } from 'node:crypto';

import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { assertBranchInScope } from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import type { CreateStockMovementDto } from '../../inventory/stock-movements/dto/create-stock-movement.dto';
import { StockMovementsService } from '../../inventory/stock-movements/stock-movements.service';
import { PurchaseEventsService } from '../common/document-events.service';
import { PurchaseNumbersService } from '../common/document-numbers.service';
import {
  MONEY_DP,
  PUR_RETURN_SOURCE_TYPE,
} from '../common/purchasing.constants';
import { PurchaseTaxService } from '../common/purchase-tax.service';
import { DebitNotesService } from '../debit-notes/debit-notes.service';

import type {
  CancelSupplierReturnDto,
  UpdateSupplierReturnDto,
} from './dto/update-supplier-return.dto';
import type {
  CreateReturnFromReceiptDto,
  CreateSupplierReturnDto,
  ReturnLineDto,
} from './dto/create-supplier-return.dto';
import type {
  CreateUnlinkedReturnDto,
  UpdateUnlinkedReturnDto,
} from './dto/unlinked-return.dto';
import type { ListSupplierReturnsQueryDto } from './dto/list-supplier-returns-query.dto';
import { SupplierReturnsRepository } from './supplier-returns.repository';
import { UnlinkedReturnsService } from './unlinked-returns.service';
import type {
  PaginatedReturns,
  ReceiptHeaderRow,
  ReceiptLineRow,
  SupplierReturnView,
} from './supplier-returns.types';

const fmt = (value: Decimal): string => value.toFixed(MONEY_DP);

interface PreparedLine {
  receipt_line_id: string;
  qty: Decimal;
  reason: string | null;
  source: ReceiptLineRow;
}

/*
 * PUR — returns to suppliers.
 * draft → posted (final) · draft → cancelled.
 */
@Injectable()
export class SupplierReturnsService {
  constructor(
    private readonly repository: SupplierReturnsRepository,
    private readonly numbers: PurchaseNumbersService,
    private readonly events: PurchaseEventsService,
    private readonly taxService: PurchaseTaxService,
    private readonly stockMovements: StockMovementsService,
    private readonly unlinked: UnlinkedReturnsService,
    private readonly debitNotes: DebitNotesService,
  ) {}

  /* ------------------------------ reads --------------------------- */

  async list(
    query: ListSupplierReturnsQueryDto,
    scope: DataScope,
  ): Promise<PaginatedReturns> {
    const [items, total] = await Promise.all([
      this.repository.findMany(query, scope),
      this.repository.count(query, scope),
    ]);

    return { items, total, page: query.page ?? 1, limit: query.limit ?? 50 };
  }

  async get(id: string, scope: DataScope): Promise<SupplierReturnView> {
    const view = await this.buildView(id);

    assertBranchInScope(scope, view.branch_id);

    return view;
  }

  /* ------------------------------ writes -------------------------- */

  async create(
    dto: CreateSupplierReturnDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SupplierReturnView> {
    const receipt = await this.requirePostedReceipt(dto.receipt_id, scope);

    if (dto.invoice_id) {
      await this.assertInvoice(dto.invoice_id, receipt.supplier_id);
    }

    const id = await this.repository.transaction(async (trx) => {
      const lines = await this.prepareLines(trx, receipt, dto.lines);

      return this.insertDraft(trx, receipt, lines, {
        return_date: dto.return_date,
        reason: dto.reason.trim(),
        notes: dto.notes?.trim() || null,
        invoice_id: dto.invoice_id ?? null,
        actorUserId: user.claims.sub,
      });
    });

    return this.buildView(id);
  }

  /*
   * Every returnable line of the receipt, qty = what is still returnable.
   */
  async createFromReceipt(
    receiptId: string,
    dto: CreateReturnFromReceiptDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SupplierReturnView> {
    await this.requirePostedReceipt(receiptId, scope);
    const lines = await this.repository.findReceiptLines(receiptId, null);
    const returnable = lines
      .map((line) => ({
        receipt_line_id: line.id,
        qty: new Decimal(line.qty_received).minus(line.qty_returned),
      }))
      .filter((line) => line.qty.gt(0));

    if (returnable.length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_RETURN',
        message: 'Every line of this receipt was already returned.',
      });
    }

    return this.create(
      {
        receipt_id: receiptId,
        return_date: dto.return_date,
        reason: dto.reason,
        notes: dto.notes,
        lines: returnable.map((line) => ({
          receipt_line_id: line.receipt_line_id,
          qty: line.qty.toFixed(MONEY_DP),
        })),
      },
      user,
      scope,
    );
  }

  async update(
    id: string,
    dto: UpdateSupplierReturnDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SupplierReturnView> {
    await this.requireScoped(id, scope);

    if (await this.isUnlinked(id)) {
      throw new ConflictException({
        code: 'USE_UNLINKED_ENDPOINT',
        message:
          'This return is not linked to a receipt; edit it with PATCH /purchasing/returns/:id/unlinked.',
      });
    }

    await this.repository.transaction(async (trx) => {
      const header = await this.lockDraft(trx, id);

      if (dto.invoice_id) {
        await this.assertInvoice(dto.invoice_id, header.supplier_id);
      }

      const data: Record<string, unknown> = {
        updated_by: user.claims.sub,
      };

      if (dto.invoice_id !== undefined) data.invoice_id = dto.invoice_id;
      if (dto.return_date !== undefined) data.return_date = dto.return_date;
      if (dto.reason !== undefined) data.reason = dto.reason.trim();
      if (dto.notes !== undefined) data.notes = dto.notes.trim() || null;

      if (dto.lines) {
        const receipt = await this.repository.findReceipt(
          header.receipt_id as string,
          trx,
        );
        const prepared = await this.prepareLines(
          trx,
          receipt as ReceiptHeaderRow,
          dto.lines,
        );
        const rows = this.lineRows(id, prepared);

        await this.repository.deleteLines(trx, id);
        await this.repository.insertLines(trx, rows.lines);
        Object.assign(data, rows.totals);
      }

      await this.repository.updateHeader(trx, id, data);
      await this.events.log(trx, {
        type: 'return',
        id,
        event: 'updated',
        actorUserId: user.claims.sub,
      });
    });

    return this.buildView(id);
  }

  async cancel(
    id: string,
    dto: CancelSupplierReturnDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SupplierReturnView> {
    await this.requireScoped(id, scope);

    if (await this.isUnlinked(id)) {
      await this.unlinked.cancel(id, dto.reason, user, scope);

      return this.buildView(id);
    }

    await this.repository.transaction(async (trx) => {
      await this.lockDraft(trx, id);
      await this.repository.updateHeader(trx, id, {
        status: 'cancelled',
        cancelled_at: new Date(),
        cancelled_by: user.claims.sub,
        cancel_reason: dto.reason.trim(),
      });
      await this.events.log(trx, {
        type: 'return',
        id,
        event: 'cancelled',
        from: 'draft',
        to: 'cancelled',
        note: dto.reason,
        actorUserId: user.claims.sub,
      });
    });

    return this.buildView(id);
  }

  /*
   * Post: stock out of every line (Dr supplier / Cr stock at cost) and
   * the tax reversal of the already invoiced part, in one transaction.
   */
  async post(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SupplierReturnView> {
    await this.requireScoped(id, scope);

    if (await this.isUnlinked(id)) {
      await this.unlinked.post(id, user, scope);

      return this.buildView(id);
    }

    const actorUserId = user.claims.sub;

    await this.repository.transaction(async (trx) => {
      const header = await this.lockDraft(trx, id);
      const receipt = await this.repository.findReceipt(
        header.receipt_id as string,
        trx,
      );

      if (!receipt || receipt.status !== 'posted') {
        throw new ConflictException({
          code: 'RECEIPT_NOT_POSTED',
          message: 'The goods receipt of this return is not posted.',
        });
      }

      const lines = await this.repository.findLines(id, trx);
      const sources = new Map(
        (
          await this.repository.findReceiptLines(
            receipt.id,
            lines.map((line) => line.receipt_line_id as string),
            trx,
            true,
          )
        ).map((row) => [row.id, row]),
      );

      let costTotal = new Decimal(0);
      let invoicedNet = new Decimal(0);
      let invoicedTax = new Decimal(0);
      /* the invoiced part of every receipt line, with its tax */
      const creditByReceiptLine = new Map<string, Decimal>();

      for (const line of lines) {
        const source = sources.get(line.receipt_line_id as string);

        if (!source) {
          throw new UnprocessableEntityException({
            code: 'RECEIPT_LINE_NOT_FOUND',
            message: `Line ${line.line_no}: the receipt line no longer exists.`,
            line_no: line.line_no,
          });
        }

        const qty = new Decimal(line.qty);
        const received = new Decimal(source.qty_received);
        const returned = new Decimal(source.qty_returned);
        const invoiced = new Decimal(source.qty_invoiced);

        if (qty.gt(received.minus(returned))) {
          throw new UnprocessableEntityException({
            code: 'RETURN_QTY_EXCEEDS_RECEIVED',
            message: `Line ${line.line_no}: only ${received.minus(returned).toFixed(MONEY_DP)} can still be returned.`,
            line_no: line.line_no,
          });
        }

        /* the part of the returned qty that was already invoiced */
        const fromInvoiced = Decimal.max(
          0,
          qty.minus(received.minus(invoiced).minus(returned)),
        );
        let lineTax = new Decimal(0);

        if (fromInvoiced.gt(0)) {
          const part = this.taxService.line(
            fromInvoiced,
            source.unit_cost,
            new Decimal(source.tax_rate),
          );

          lineTax = part.tax;
          invoicedNet = invoicedNet.plus(part.net);
          invoicedTax = invoicedTax.plus(part.tax);
          creditByReceiptLine.set(
            line.receipt_line_id as string,
            (
              creditByReceiptLine.get(line.receipt_line_id as string) ??
              new Decimal(0)
            )
              .plus(part.net)
              .plus(part.tax),
          );
        }

        const batchId = source.batch_no
          ? await this.repository.findBatchId(
              trx,
              line.item_id,
              source.batch_no,
            )
          : null;

        /* the VAT posts inside the stock entry of this line */
        await this.repository.updateLine(trx, line.id, {
          posted_tax: fmt(lineTax),
        });

        const movementDto: CreateStockMovementDto = {
          item_id: line.item_id,
          warehouse_id: header.warehouse_id,
          movement_type: 'issue',
          qty: qty.toNumber(),
          uom_id: line.uom_id,
          batch_id: batchId ?? undefined,
          reason:
            `${header.return_number} — ${line.reason ?? header.reason}`.slice(
              0,
              500,
            ),
          source_type: PUR_RETURN_SOURCE_TYPE,
          source_ref_id: line.id,
        };

        let rows;

        try {
          rows = await this.stockMovements.postDocumentMovement(
            trx,
            movementDto,
            actorUserId,
            scope,
            user.authorization.assignments,
            { supplierReturnOf: header.supplier_id },
          );
        } catch (error) {
          throw this.withLineNo(error, line.line_no);
        }

        const lineCost = rows
          .reduce((sum, row) => sum.plus(row.total_cost ?? 0), new Decimal(0))
          .abs();

        costTotal = costTotal.plus(lineCost);
        await this.repository.updateLine(trx, line.id, {
          movement_group_id: rows[0]?.movement_group_id ?? null,
          cost_amount: fmt(lineCost),
        });
        await this.repository.addReturned(
          trx,
          line.receipt_line_id as string,
          qty.toFixed(MONEY_DP),
        );
        /* a second line of the same receipt line sees the new total */
        source.qty_returned = returned.plus(qty).toFixed(MONEY_DP);
      }

      const postedInfo = await this.repository.postingInfo(id, trx);
      const mainEntry = postedInfo.journal_entries[0]?.id ?? null;

      /*
       * The supplier's credit goes against the invoices that billed
       * these goods; what an already paid invoice cannot take stays an
       * unapplied supplier credit (the ledger carries it either way).
       */
      const unapplied = await this.applyInvoiceCredits(
        trx,
        header.supplier_id,
        header.invoice_id,
        id,
        creditByReceiptLine,
        actorUserId,
      );

      await this.repository.updateHeader(trx, id, {
        status: 'posted',
        posted_at: new Date(),
        posted_by: actorUserId,
        tax_journal_entry_id: invoicedTax.gt(0) ? mainEntry : null,
        journal_entry_id: mainEntry,
        cost_amount: fmt(costTotal),
        posted_tax: fmt(invoicedTax),
      });
      await this.debitNotes.createForPostedReturn(
        trx,
        {
          id,
          supplier_id: header.supplier_id,
          branch_id: header.branch_id,
          invoice_id: header.invoice_id,
          return_date: header.return_date,
          reason: header.reason,
          subtotal: header.subtotal,
          tax_total: header.tax_total,
          total: header.total,
        },
        actorUserId,
      );
      await this.events.log(trx, {
        type: 'return',
        id,
        event: 'posted',
        from: 'draft',
        to: 'posted',
        note: invoicedTax.gt(0)
          ? `Input VAT reversed: ${fmt(invoicedTax)} on ${fmt(invoicedNet)}${
              unapplied.gt(0)
                ? `; unapplied supplier credit ${fmt(unapplied)}`
                : ''
            }`
          : null,
        actorUserId,
      });
    });

    return this.buildView(id);
  }

  /*
   * Reverses a posted return: the stock comes back (its entry is
   * mirrored), the receipt lines can be returned again, the supplier
   * credits and the debit note are cancelled. Blocked while a refund
   * voucher is linked to the return.
   */
  async reverse(
    id: string,
    dto: CancelSupplierReturnDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SupplierReturnView> {
    await this.requireScoped(id, scope);

    const actorUserId = user.claims.sub;

    await this.repository.transaction(async (trx) => {
      const header = await this.repository.findHeader(id, trx, true);

      if (!header || header.status !== 'posted') {
        throw new ConflictException({
          code: 'RETURN_NOT_POSTED',
          message: 'Only a posted return can be reversed.',
          status: header?.status ?? null,
        });
      }

      const info = await this.repository.postingInfo(id, trx);

      if (new Decimal(info.refunded).gt(0)) {
        throw new ConflictException({
          code: 'RETURN_HAS_REFUND',
          message:
            'A receipt voucher is linked to this return. Void the refund first.',
          refunded_amount: new Decimal(info.refunded).toFixed(MONEY_DP),
        });
      }

      const why = dto.reason.trim();
      const reason = `Reversal of ${header.return_number}: ${why}`;
      const lines = await this.repository.findLines(id, trx);

      for (const line of lines) {
        if (line.movement_group_id) {
          const moved = await trx('inv_stock_movements')
            .withSchema('app')
            .where({ movement_group_id: line.movement_group_id })
            .whereNull('reversed_movement_id')
            .select<{ id: string }[]>('id');

          for (const movement of moved) {
            await this.stockMovements.postInternalReversal(
              trx,
              movement.id,
              reason.slice(0, 500),
              actorUserId,
            );
          }
        }

        if (line.receipt_line_id) {
          await this.repository.addReturned(
            trx,
            line.receipt_line_id,
            new Decimal(line.qty).negated().toFixed(MONEY_DP),
          );
        }
      }

      await this.repository.releaseInvoiceCredits(trx, id);
      await this.repository.cancelDebitNotesOfReturn(
        trx,
        id,
        dto.reason.trim(),
        actorUserId,
      );
      await this.repository.updateHeader(trx, id, {
        status: 'reversed',
        reversed_at: new Date(),
        reversed_by: actorUserId,
        reverse_reason: dto.reason.trim().slice(0, 500),
      });
      await this.events.log(trx, {
        type: 'return',
        id,
        event: 'reversed',
        from: 'posted',
        to: 'reversed',
        note: dto.reason,
        actorUserId,
      });
    });

    return this.buildView(id);
  }

  /* ------------------------------ unlinked (BR-PUR-07) ------------ */

  async createUnlinked(
    dto: CreateUnlinkedReturnDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SupplierReturnView> {
    return this.buildView(await this.unlinked.create(dto, user, scope));
  }

  async updateUnlinked(
    id: string,
    dto: UpdateUnlinkedReturnDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SupplierReturnView> {
    await this.requireScoped(id, scope);
    await this.unlinked.update(id, dto, user, scope);

    return this.buildView(id);
  }

  async submitUnlinked(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SupplierReturnView> {
    await this.unlinked.submit(id, user, scope);

    return this.buildView(id);
  }

  async approveUnlinked(
    id: string,
    note: string | undefined,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SupplierReturnView> {
    await this.unlinked.approve(id, note, user, scope);

    return this.buildView(id);
  }

  async rejectUnlinked(
    id: string,
    note: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SupplierReturnView> {
    await this.unlinked.reject(id, note, user, scope);

    return this.buildView(id);
  }

  private async isUnlinked(id: string): Promise<boolean> {
    const header = await this.repository.findHeader(id);

    return header?.return_type === 'unlinked';
  }

  /* ------------------------------ helpers ------------------------- */

  private async applyInvoiceCredits(
    trx: Knex.Transaction,
    supplierId: string,
    preferredInvoiceId: string | null,
    returnId: string,
    credits: Map<string, Decimal>,
    actorUserId: string,
  ): Promise<Decimal> {
    let unappliedTotal = new Decimal(0);

    for (const [receiptLineId, amount] of credits) {
      let remaining = amount;
      const invoices = await this.repository.findInvoicesOfReceiptLine(
        trx,
        receiptLineId,
        preferredInvoiceId,
      );

      for (const invoice of invoices) {
        if (remaining.lte(0)) break;

        const open = new Decimal(invoice.total)
          .minus(invoice.paid_amount)
          .minus(invoice.credited_amount);
        const take = Decimal.min(open, remaining);

        if (take.lte(0)) continue;

        await this.repository.addInvoiceCredit(trx, {
          supplier_id: supplierId,
          invoice_id: invoice.id,
          return_id: returnId,
          amount: take.toFixed(MONEY_DP),
          created_by: actorUserId,
        });
        remaining = remaining.minus(take);
      }

      if (remaining.gt(0)) {
        await this.repository.addInvoiceCredit(trx, {
          supplier_id: supplierId,
          invoice_id: null,
          return_id: returnId,
          amount: remaining.toFixed(MONEY_DP),
          created_by: actorUserId,
        });
        unappliedTotal = unappliedTotal.plus(remaining);
      }
    }

    return unappliedTotal;
  }

  private withLineNo(error: unknown, lineNo: number): unknown {
    if (
      error instanceof UnprocessableEntityException ||
      error instanceof ConflictException ||
      error instanceof NotFoundException
    ) {
      const response = error.getResponse();

      if (typeof response === 'object') {
        return new (error.constructor as new (body: object) => Error)({
          ...response,
          line_no: lineNo,
        });
      }
    }

    return error;
  }

  private async requireScoped(id: string, scope: DataScope): Promise<void> {
    const header = await this.repository.findHeader(id);

    if (!header) {
      throw new NotFoundException({
        code: 'RETURN_NOT_FOUND',
        message: 'Return was not found.',
      });
    }

    assertBranchInScope(scope, header.branch_id);
  }

  private async lockDraft(trx: Knex.Transaction, id: string) {
    const header = await this.repository.findHeader(id, trx, true);

    if (!header) {
      throw new NotFoundException({
        code: 'RETURN_NOT_FOUND',
        message: 'Return was not found.',
      });
    }

    if (header.status !== 'draft') {
      throw new ConflictException({
        code: 'RETURN_NOT_DRAFT',
        message: `The return is ${header.status}; only a draft can be changed.`,
        status: header.status,
      });
    }

    return header;
  }

  private async requirePostedReceipt(
    receiptId: string,
    scope: DataScope,
  ): Promise<ReceiptHeaderRow> {
    const receipt = await this.repository.findReceipt(receiptId);

    if (!receipt) {
      throw new NotFoundException({
        code: 'RECEIPT_NOT_FOUND',
        message: 'Goods receipt was not found.',
      });
    }

    assertBranchInScope(scope, receipt.branch_id);

    if (receipt.status !== 'posted') {
      throw new ConflictException({
        code: 'RECEIPT_NOT_POSTED',
        message: 'Only a posted goods receipt can be returned to the supplier.',
        status: receipt.status,
      });
    }

    return receipt;
  }

  private async assertInvoice(
    invoiceId: string,
    supplierId: string,
  ): Promise<void> {
    if (
      !(await this.repository.invoiceBelongsToSupplier(invoiceId, supplierId))
    ) {
      throw new UnprocessableEntityException({
        code: 'INVOICE_SUPPLIER_MISMATCH',
        message: 'The invoice does not exist or belongs to another supplier.',
      });
    }
  }

  /*
   * Lines of a return: the receipt line must belong to the receipt, no
   * duplicates, qty ≤ received − returned.
   */
  private async prepareLines(
    trx: Knex.Transaction,
    receipt: ReceiptHeaderRow,
    dtoLines: ReturnLineDto[],
  ): Promise<PreparedLine[]> {
    const ids = dtoLines.map((line) => line.receipt_line_id);

    if (new Set(ids).size !== ids.length) {
      throw new UnprocessableEntityException({
        code: 'DUPLICATE_RECEIPT_LINE',
        message: 'A receipt line can appear only once in a return.',
      });
    }

    const sources = new Map(
      (await this.repository.findReceiptLines(receipt.id, ids, trx)).map(
        (row) => [row.id, row],
      ),
    );

    return dtoLines.map((line, index) => {
      const source = sources.get(line.receipt_line_id);

      if (!source) {
        throw new UnprocessableEntityException({
          code: 'RECEIPT_LINE_NOT_FOUND',
          message: `Line ${index + 1}: the line does not belong to the receipt.`,
          line_no: index + 1,
        });
      }

      const qty = new Decimal(line.qty);
      const available = new Decimal(source.qty_received).minus(
        source.qty_returned,
      );

      if (!qty.gt(0)) {
        throw new UnprocessableEntityException({
          code: 'INVALID_QUANTITY',
          message: `Line ${index + 1}: qty must be greater than zero.`,
          line_no: index + 1,
        });
      }

      if (qty.gt(available)) {
        throw new UnprocessableEntityException({
          code: 'RETURN_QTY_EXCEEDS_RECEIVED',
          message: `Line ${index + 1}: only ${available.toFixed(MONEY_DP)} can still be returned.`,
          line_no: index + 1,
          available: available.toFixed(MONEY_DP),
        });
      }

      return {
        receipt_line_id: line.receipt_line_id,
        qty,
        reason: line.reason?.trim() || null,
        source,
      };
    });
  }

  private lineRows(
    returnId: string,
    lines: PreparedLine[],
  ): {
    lines: Record<string, unknown>[];
    totals: { subtotal: string; tax_total: string; total: string };
  } {
    let subtotal = new Decimal(0);
    let tax = new Decimal(0);

    const rows = lines.map((line, index) => {
      const amounts = this.taxService.line(
        line.qty,
        line.source.unit_cost,
        new Decimal(line.source.tax_rate),
      );

      subtotal = subtotal.plus(amounts.net);
      tax = tax.plus(amounts.tax);

      return {
        id: randomUUID(),
        return_id: returnId,
        line_no: index + 1,
        receipt_line_id: line.receipt_line_id,
        item_id: line.source.item_id,
        uom_id: line.source.uom_id,
        qty: fmt(line.qty),
        unit_cost: line.source.unit_cost,
        tax_group_code: line.source.tax_group_code,
        tax_rate: line.source.tax_rate,
        net_amount: fmt(amounts.net),
        tax_amount: fmt(amounts.tax),
        reason: line.reason,
      };
    });

    return {
      lines: rows,
      totals: {
        subtotal: fmt(subtotal),
        tax_total: fmt(tax),
        total: fmt(subtotal.plus(tax)),
      },
    };
  }

  private async insertDraft(
    trx: Knex.Transaction,
    receipt: ReceiptHeaderRow,
    lines: PreparedLine[],
    data: {
      return_date: string;
      reason: string;
      notes: string | null;
      invoice_id: string | null;
      actorUserId: string;
    },
  ): Promise<string> {
    const id = randomUUID();
    const number = await this.numbers.next(trx, 'return');
    const rows = this.lineRows(id, lines);

    await this.repository.insertHeader(trx, {
      id,
      return_number: number,
      supplier_id: receipt.supplier_id,
      receipt_id: receipt.id,
      invoice_id: data.invoice_id,
      branch_id: receipt.branch_id,
      warehouse_id: receipt.warehouse_id,
      status: 'draft',
      return_date: data.return_date,
      reason: data.reason,
      notes: data.notes,
      ...rows.totals,
      created_by: data.actorUserId,
    });
    await this.repository.insertLines(trx, rows.lines);
    await this.events.log(trx, {
      type: 'return',
      id,
      event: 'created',
      to: 'draft',
      actorUserId: data.actorUserId,
    });

    return id;
  }

  private async buildView(id: string): Promise<SupplierReturnView> {
    const header = await this.repository.findView(id);

    if (!header) {
      throw new NotFoundException({
        code: 'RETURN_NOT_FOUND',
        message: 'Return was not found.',
      });
    }

    const [lines, events, info] = await Promise.all([
      this.repository.findLines(id),
      this.repository.findEvents(id),
      this.repository.postingInfo(id),
    ]);
    /* what the supplier owes back: stock cost + the VAT reversed with it */
    const credit =
      header.cost_amount === null
        ? new Decimal(header.total)
        : new Decimal(header.cost_amount).plus(header.posted_tax ?? 0);
    const refunded = new Decimal(info.refunded);
    const refundable =
      header.status === 'posted'
        ? Decimal.max(credit.minus(refunded), 0)
        : new Decimal(0);

    return {
      id: header.id,
      return_number: header.return_number,
      status: header.status,
      supplier_id: header.supplier_id,
      supplier_name: header.supplier_name,
      receipt_id: header.receipt_id,
      receipt_number: header.receipt_number,
      invoice_id: header.invoice_id,
      branch_id: header.branch_id,
      warehouse_id: header.warehouse_id,
      return_date: String(header.return_date).slice(0, 10),
      reason: header.reason,
      notes: header.notes,
      subtotal: new Decimal(header.subtotal).toFixed(MONEY_DP),
      tax_total: new Decimal(header.tax_total).toFixed(MONEY_DP),
      total: new Decimal(header.total).toFixed(MONEY_DP),
      return_type: header.return_type,
      reason_code: header.reason_code,
      approved_by: header.approved_by,
      approved_at: header.approved_at,
      approval_note: header.approval_note,
      tax_journal_entry_id: header.tax_journal_entry_id,
      stock_movement_group_id:
        lines.find((line) => line.movement_group_id)?.movement_group_id ?? null,
      journal_entry_id: header.journal_entry_id,
      journal_entries: info.journal_entries,
      debit_note_id: info.debit_note_id,
      cost_amount:
        header.cost_amount === null
          ? null
          : new Decimal(header.cost_amount).toFixed(MONEY_DP),
      tax_amount:
        header.posted_tax === null
          ? null
          : new Decimal(header.posted_tax).toFixed(MONEY_DP),
      refunded_amount: refunded.toFixed(MONEY_DP),
      refundable_amount: refundable.toFixed(MONEY_DP),
      posted_at: header.posted_at,
      posted_by: header.posted_by,
      cancelled_at: header.cancelled_at,
      cancel_reason: header.cancel_reason,
      created_at: header.created_at,
      created_by: header.created_by,
      lines,
      events,
    };
  }
}
