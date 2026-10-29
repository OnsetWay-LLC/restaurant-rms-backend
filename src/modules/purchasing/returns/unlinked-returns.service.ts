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
import { BooksService } from '../../accounting/books/books.service';
import { SupplierAccountsService } from '../../accounting/inventory-posting/supplier-accounts.service';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import type { CreateStockMovementDto } from '../../inventory/stock-movements/dto/create-stock-movement.dto';
import { StockMovementsService } from '../../inventory/stock-movements/stock-movements.service';
import { DebitNotesService } from '../debit-notes/debit-notes.service';
import { PurchaseEventsService } from '../common/document-events.service';
import { PurchaseNumbersService } from '../common/document-numbers.service';
import { PurchaseSettingsService } from '../common/purchase-settings.service';
import { PurchaseTaxService } from '../common/purchase-tax.service';
import {
  MONEY_DP,
  PUR_RETURN_SOURCE_TYPE,
  PUR_SOURCE_MODULE,
} from '../common/purchasing.constants';

import type {
  CreateUnlinkedReturnDto,
  UnlinkedReturnLineDto,
  UpdateUnlinkedReturnDto,
} from './dto/unlinked-return.dto';
import { SupplierReturnsRepository } from './supplier-returns.repository';
import type { ReturnHeaderRow } from './supplier-returns.types';

const fmt = (value: Decimal): string => value.toFixed(MONEY_DP);

/*
 * Pure: the legal next status of an unlinked return.
 *   draft → pending_approval (needs approval) | approved (no approval needed)
 *   pending_approval → approved | draft (rejected)
 *   approved → posted
 */
export function nextAfterSubmit(
  requiresApproval: boolean,
): 'pending_approval' | 'approved' {
  return requiresApproval ? 'pending_approval' : 'approved';
}

/*
 * FR-PUR-012 / BR-PUR-07 — a return to a supplier that is not linked to
 * a goods receipt. Same ledger effect as a linked return: stock out at
 * cost, the supplier is credited the entered price (the difference to
 * the stock cost goes to the inventory adjustment account, exactly as
 * for a linked return) and the input VAT is reversed.
 */
@Injectable()
export class UnlinkedReturnsService {
  constructor(
    private readonly repository: SupplierReturnsRepository,
    private readonly numbers: PurchaseNumbersService,
    private readonly events: PurchaseEventsService,
    private readonly settings: PurchaseSettingsService,
    private readonly taxService: PurchaseTaxService,
    private readonly stockMovements: StockMovementsService,
    private readonly postingService: PostingService,
    private readonly mappingsService: MappingsService,
    private readonly supplierAccounts: SupplierAccountsService,
    private readonly books: BooksService,
    private readonly debitNotes: DebitNotesService,
  ) {}

  /* ------------------------------ draft --------------------------- */

  async create(
    dto: CreateUnlinkedReturnDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<string> {
    const actorUserId = user.claims.sub;

    return this.repository.transaction(async (trx) => {
      const supplier = await this.repository.findSupplier(dto.supplier_id, trx);

      if (!supplier) {
        throw new NotFoundException({
          code: 'SUPPLIER_NOT_FOUND',
          message: 'Supplier was not found.',
        });
      }

      const warehouse = await this.requireWarehouse(trx, dto.warehouse_id);
      const branchId =
        warehouse.branch_id ?? (await this.books.motherBranchId());

      assertBranchInScope(scope, branchId);

      if (dto.invoice_id) {
        await this.assertInvoice(dto.invoice_id, dto.supplier_id);
      }

      const id = randomUUID();
      const prepared = await this.prepare(
        trx,
        dto.lines,
        id,
        branchId,
        dto.return_date,
      );
      const number = await this.numbers.next(trx, 'return');

      await this.repository.insertHeader(trx, {
        id,
        return_number: number,
        supplier_id: dto.supplier_id,
        receipt_id: null,
        invoice_id: dto.invoice_id ?? null,
        branch_id: branchId,
        warehouse_id: dto.warehouse_id,
        status: 'draft',
        return_type: 'unlinked',
        return_date: dto.return_date,
        reason: dto.reason.trim(),
        reason_code: dto.reason_code?.trim().toLowerCase() || null,
        notes: dto.notes?.trim() || null,
        ...prepared.totals,
        created_by: actorUserId,
      });
      await this.repository.insertLines(trx, prepared.rows);
      await this.events.log(trx, {
        type: 'return',
        id,
        event: 'created',
        to: 'draft',
        note: 'Unlinked return',
        actorUserId,
      });

      return id;
    });
  }

  async update(
    id: string,
    dto: UpdateUnlinkedReturnDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<void> {
    await this.repository.transaction(async (trx) => {
      const header = await this.lock(trx, id, scope, ['draft']);
      const data: Record<string, unknown> = { updated_by: user.claims.sub };

      if (dto.invoice_id !== undefined) {
        if (dto.invoice_id)
          await this.assertInvoice(dto.invoice_id, header.supplier_id);
        data.invoice_id = dto.invoice_id;
      }

      if (dto.return_date !== undefined) data.return_date = dto.return_date;
      if (dto.reason !== undefined) data.reason = dto.reason.trim();
      if (dto.reason_code !== undefined) {
        data.reason_code = dto.reason_code.trim().toLowerCase() || null;
      }
      if (dto.notes !== undefined) data.notes = dto.notes.trim() || null;

      if (dto.lines) {
        const prepared = await this.prepare(
          trx,
          dto.lines,
          id,
          header.branch_id,
          dto.return_date ?? header.return_date,
        );

        await this.repository.deleteLines(trx, id);
        await this.repository.insertLines(trx, prepared.rows);
        Object.assign(data, prepared.totals);
      }

      await this.repository.updateHeader(trx, id, data);
      await this.events.log(trx, {
        type: 'return',
        id,
        event: 'updated',
        actorUserId: user.claims.sub,
      });
    });
  }

  /* ------------------------------ approval ------------------------ */

  async submit(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<void> {
    const settings = await this.settings.get();

    await this.repository.transaction(async (trx) => {
      const header = await this.lock(trx, id, scope, ['draft']);
      const lines = await this.repository.findLines(id, trx);

      if (lines.length === 0) {
        throw new UnprocessableEntityException({
          code: 'RETURN_HAS_NO_LINES',
          message: 'Add at least one line before submitting.',
        });
      }

      const next = nextAfterSubmit(settings.unlinked_return_requires_approval);

      await this.repository.updateHeader(trx, id, {
        status: next,
        approved_by: next === 'approved' ? user.claims.sub : null,
        approved_at: next === 'approved' ? new Date() : null,
      });
      await this.events.log(trx, {
        type: 'return',
        id,
        event: next === 'approved' ? 'submitted_auto_approved' : 'submitted',
        from: header.status,
        to: next,
        actorUserId: user.claims.sub,
      });
    });
  }

  async approve(
    id: string,
    note: string | undefined,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<void> {
    await this.repository.transaction(async (trx) => {
      await this.lock(trx, id, scope, ['pending_approval']);
      await this.repository.updateHeader(trx, id, {
        status: 'approved',
        approved_by: user.claims.sub,
        approved_at: new Date(),
        approval_note: note?.trim() || null,
      });
      await this.events.log(trx, {
        type: 'return',
        id,
        event: 'approved',
        from: 'pending_approval',
        to: 'approved',
        note: note ?? null,
        actorUserId: user.claims.sub,
      });
    });
  }

  async reject(
    id: string,
    note: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<void> {
    await this.repository.transaction(async (trx) => {
      await this.lock(trx, id, scope, ['pending_approval']);
      await this.repository.updateHeader(trx, id, {
        status: 'draft',
        approval_note: note.trim(),
      });
      await this.events.log(trx, {
        type: 'return',
        id,
        event: 'rejected',
        from: 'pending_approval',
        to: 'draft',
        note,
        actorUserId: user.claims.sub,
      });
    });
  }

  async cancel(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<void> {
    await this.repository.transaction(async (trx) => {
      const header = await this.lock(trx, id, scope, [
        'draft',
        'pending_approval',
        'approved',
      ]);

      await this.repository.updateHeader(trx, id, {
        status: 'cancelled',
        cancelled_at: new Date(),
        cancelled_by: user.claims.sub,
        cancel_reason: reason.trim(),
      });
      await this.events.log(trx, {
        type: 'return',
        id,
        event: 'cancelled',
        from: header.status,
        to: 'cancelled',
        note: reason,
        actorUserId: user.claims.sub,
      });
    });
  }

  /* ------------------------------ post ---------------------------- */

  async post(
    id: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<void> {
    const actorUserId = user.claims.sub;

    await this.repository.transaction(async (trx) => {
      const header = await this.lock(trx, id, scope, ['approved']);
      const lines = await this.repository.findLines(id, trx);
      let tax = new Decimal(0);
      let net = new Decimal(0);

      for (const line of lines) {
        const qty = new Decimal(line.qty);
        const batchId = line.batch_no
          ? await this.repository.findBatchId(trx, line.item_id, line.batch_no)
          : null;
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

        await this.repository.updateLine(trx, line.id, {
          movement_group_id: rows[0]?.movement_group_id ?? null,
        });
        net = net.plus(line.net_amount);
        tax = tax.plus(line.tax_amount);
      }

      let taxEntryId: string | null = null;

      if (tax.gt(0)) {
        taxEntryId = await this.postTaxReversal(trx, header, tax, actorUserId);
      }

      await this.applyCredit(trx, header, net.plus(tax), actorUserId);
      await this.repository.updateHeader(trx, id, {
        status: 'posted',
        posted_at: new Date(),
        posted_by: actorUserId,
        tax_journal_entry_id: taxEntryId,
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
        from: 'approved',
        to: 'posted',
        note: `Input VAT reversed: ${fmt(tax)} on ${fmt(net)}`,
        actorUserId,
      });
    });
  }

  /* ------------------------------ helpers ------------------------- */

  private async prepare(
    trx: Knex.Transaction,
    dtoLines: UnlinkedReturnLineDto[],
    returnId: string,
    branchId: string,
    date: string,
  ): Promise<{
    rows: Record<string, unknown>[];
    totals: { subtotal: string; tax_total: string; total: string };
  }> {
    const codes = dtoLines.map((line) =>
      line.tax_group_code?.trim().toUpperCase(),
    );

    this.taxService.requireCodes(codes);

    const rates = await this.taxService.ratesFor(codes, branchId, date);
    let subtotal = new Decimal(0);
    let taxTotal = new Decimal(0);
    const rows: Record<string, unknown>[] = [];

    for (const [index, line] of dtoLines.entries()) {
      const item = await trx('inv_items')
        .withSchema('app')
        .select('id')
        .where({ id: line.item_id })
        .first<{ id: string } | undefined>();

      if (!item) {
        throw new UnprocessableEntityException({
          code: 'ITEM_NOT_FOUND',
          message: `Line ${index + 1}: the item does not exist.`,
          line_no: index + 1,
        });
      }

      const code = codes[index];
      const rate = rates.get(code) ?? new Decimal(0);
      const amounts = this.taxService.line(
        new Decimal(line.qty),
        new Decimal(line.unit_cost),
        rate,
      );

      subtotal = subtotal.plus(amounts.net);
      taxTotal = taxTotal.plus(amounts.tax);
      rows.push({
        id: randomUUID(),
        return_id: returnId,
        line_no: index + 1,
        receipt_line_id: null,
        item_id: line.item_id,
        uom_id: line.uom_id,
        qty: new Decimal(line.qty).toFixed(MONEY_DP),
        unit_cost: new Decimal(line.unit_cost).toFixed(MONEY_DP),
        tax_group_code: code,
        tax_rate: rate.toFixed(MONEY_DP),
        net_amount: fmt(amounts.net),
        tax_amount: fmt(amounts.tax),
        batch_no: line.batch_no?.trim() || null,
        reason: line.reason?.trim() || null,
      });
    }

    return {
      rows,
      totals: {
        subtotal: fmt(subtotal),
        tax_total: fmt(taxTotal),
        total: fmt(subtotal.plus(taxTotal)),
      },
    };
  }

  /*
   * The supplier's credit goes to the invoice named on the return (up to
   * what is still open); the rest stays an unapplied supplier credit.
   */
  private async applyCredit(
    trx: Knex.Transaction,
    header: ReturnHeaderRow,
    amount: Decimal,
    actorUserId: string,
  ): Promise<void> {
    let remaining = amount;

    if (header.invoice_id) {
      const invoice = (await trx('pur_invoices')
        .withSchema('app')
        .where({ id: header.invoice_id, status: 'posted' })
        .forUpdate()
        .first()) as
        | {
            id: string;
            total: string;
            paid_amount: string;
            credited_amount: string;
          }
        | undefined;

      if (invoice) {
        const open = new Decimal(invoice.total)
          .minus(invoice.paid_amount)
          .minus(invoice.credited_amount);
        const take = Decimal.min(open, remaining);

        if (take.gt(0)) {
          await this.repository.addInvoiceCredit(trx, {
            supplier_id: header.supplier_id,
            invoice_id: invoice.id,
            return_id: header.id,
            amount: fmt(take),
            created_by: actorUserId,
          });
          remaining = remaining.minus(take);
        }
      }
    }

    if (remaining.gt(0)) {
      await this.repository.addInvoiceCredit(trx, {
        supplier_id: header.supplier_id,
        invoice_id: null,
        return_id: header.id,
        amount: fmt(remaining),
        created_by: actorUserId,
      });
    }
  }

  private async postTaxReversal(
    trx: Knex.Transaction,
    header: ReturnHeaderRow,
    tax: Decimal,
    actorUserId: string,
  ): Promise<string> {
    const supplier = await this.repository.findSupplier(
      header.supplier_id,
      trx,
    );

    if (!supplier) {
      throw new NotFoundException({
        code: 'SUPPLIER_NOT_FOUND',
        message: 'Supplier was not found.',
      });
    }

    const bookId = header.branch_id;
    const payableId = await this.supplierAccounts.requireSupplierAccount(
      trx,
      supplier,
      bookId,
      actorUserId,
    );
    const inputVatId = await this.mappingsService.resolveAccountId(
      'input_vat',
      bookId,
      trx,
    );
    const value = fmt(tax);
    const description = `${header.return_number} — input VAT reversal (supplier return)`;
    const entry = await this.postingService.postEntry(
      trx,
      {
        entry_date: header.return_date,
        entry_type: 'purchase',
        description,
        source_module: PUR_SOURCE_MODULE,
        source_event_id: header.id,
        amounts_in: 'branch_currency',
        lines: [
          {
            account_id: payableId,
            branch_id: bookId,
            debit: value,
            description,
          },
          {
            account_id: inputVatId,
            branch_id: bookId,
            credit: value,
            description,
          },
        ],
      },
      actorUserId,
    );

    return entry.id;
  }

  private async lock(
    trx: Knex.Transaction,
    id: string,
    scope: DataScope,
    statuses: string[],
  ): Promise<ReturnHeaderRow> {
    const header = await this.repository.findHeader(id, trx, true);

    if (!header) {
      throw new NotFoundException({
        code: 'RETURN_NOT_FOUND',
        message: 'Return was not found.',
      });
    }

    assertBranchInScope(scope, header.branch_id);

    if (
      header.return_type !== 'unlinked' ||
      !statuses.includes(header.status)
    ) {
      throw new ConflictException({
        code: 'RETURN_STATE',
        message: `The return is ${header.status}; this action needs ${statuses.join(' / ')}.`,
        status: header.status,
      });
    }

    return header;
  }

  private async requireWarehouse(
    trx: Knex.Transaction,
    id: string,
  ): Promise<{ id: string; branch_id: string | null }> {
    const row = (await trx('warehouses')
      .withSchema('app')
      .select('id', 'branch_id')
      .where({ id })
      .first()) as { id: string; branch_id: string | null } | undefined;

    if (!row) {
      throw new UnprocessableEntityException({
        code: 'WAREHOUSE_NOT_FOUND',
        message: 'Warehouse was not found.',
      });
    }

    return row;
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
}
