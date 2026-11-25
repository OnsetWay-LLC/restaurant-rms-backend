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

import {
  ACCOUNTING_CLASSES,
  COGS_KEY_BY_CLASS,
  INVENTORY_KEY_BY_CLASS,
} from '../../accounting/accounting.constants';
import type { AccountingClass } from '../../accounting/accounting.constants';
import { BooksService } from '../../accounting/books/books.service';
import { SupplierAccountsService } from '../../accounting/inventory-posting/supplier-accounts.service';
import { FxRatesService } from '../../accounting/fx/fx-rates.service';
import { JournalEntriesService } from '../../accounting/journal-entries/journal-entries.service';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import type { PostingLineInput } from '../../accounting/journal-entries/journal-entries.types';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import { RulePostingService } from '../../accounting/posting-rules/rule-posting.service';
import { ApprovalsService } from '../../approvals/approvals.service';
import type {
  ApprovalActor,
  ApprovalDocument,
} from '../../approvals/approvals.types';
import { PurchaseEventsService } from '../common/document-events.service';
import { PurchaseNumbersService } from '../common/document-numbers.service';
import { PurchaseOrderStatusService } from '../common/order-status.service';
import { PurchaseSettingsService } from '../common/purchase-settings.service';
import { PurchaseTaxService } from '../common/purchase-tax.service';
import { PUR_SOURCE_MODULE } from '../common/purchasing.constants';

import type { CreatePurchaseInvoiceDto } from './dto/create-purchase-invoice.dto';
import type { InvoiceFromDocumentDto } from './dto/invoice-from-document.dto';
import type { ListPurchaseInvoicesQueryDto } from './dto/list-purchase-invoices-query.dto';
import type { PurchaseInvoiceLineDto } from './dto/purchase-invoice-line.dto';
import type { UpdatePurchaseInvoiceDto } from './dto/update-purchase-invoice.dto';
import { InvoiceMatchService } from './invoice-match.service';
import { toBookCurrency } from './invoice-fx';
import type { InvoiceFx } from './invoice-fx';
import { PurchaseInvoicesRepository } from './purchase-invoices.repository';
import type {
  InvoiceMatchResultView,
  InvoiceReceiptLineRow,
  InvoiceStatus,
  InvoiceSupplierRow,
  PaginatedInvoices,
  PreparedInvoiceLine,
  PurchaseInvoiceDetail,
  PurchaseInvoiceRow,
} from './purchase-invoices.types';

function addDays(date: string, days: number): string {
  const base = new Date(`${date.slice(0, 10)}T00:00:00Z`);

  base.setUTCDate(base.getUTCDate() + days);

  return base.toISOString().slice(0, 10);
}

/*
 * Pure: is the computed invoice total within tolerance of the total
 * printed on the supplier's invoice? Within when the difference is at
 * most the fixed amount OR at most the percentage of the declared total.
 */
export function checkDeclaredTotal(
  computed: Decimal.Value,
  declared: Decimal.Value,
  tolerancePct: Decimal.Value,
  toleranceAmount: Decimal.Value,
): { difference: string; within: boolean } {
  const diff = new Decimal(computed).minus(declared);
  const abs = diff.abs();
  const pctLimit = new Decimal(declared)
    .abs()
    .times(tolerancePct)
    .dividedBy(100);
  const within = abs.lte(toleranceAmount) || abs.lte(pctLimit);

  return { difference: diff.toFixed(4), within };
}

interface FreeAdjustment {
  line_id: string;
  item_id: string;
  accounting_class: AccountingClass;
  total_amount: Decimal;
  inventory_amount: Decimal;
  cogs_amount: Decimal;
  qty_basis: Decimal;
}

/*
 * PUR — supplier invoices. draft → (blocked) → pending_approval →
 * posted → reversed · draft / blocked → cancelled.
 *
 * Accounting. The goods receipt already booked Dr stock / Cr supplier at
 * the receipt cost, so for the goods lines the invoice posts only what
 * is new:
 *   Dr input VAT                      (tax of the invoice)
 *   Cr supplier account               (tax)
 * A goods line takes the receipt price unless the invoice line sends its own
 * unit_price (P2): the difference is the price variance (Dr/Cr inventory
 * adjustment) and is checked against the match tolerance.
 * Expense (service) lines post in full: Dr expense account + Dr input
 * VAT / Cr supplier account.
 */
@Injectable()
export class PurchaseInvoicesService {
  constructor(
    private readonly repository: PurchaseInvoicesRepository,
    private readonly matcher: InvoiceMatchService,
    private readonly settings: PurchaseSettingsService,
    private readonly numbers: PurchaseNumbersService,
    private readonly events: PurchaseEventsService,
    private readonly orderStatus: PurchaseOrderStatusService,
    private readonly tax: PurchaseTaxService,
    private readonly approvals: ApprovalsService,
    private readonly books: BooksService,
    private readonly postingService: PostingService,
    private readonly mappings: MappingsService,
    private readonly supplierAccounts: SupplierAccountsService,
    private readonly journalEntries: JournalEntriesService,
    private readonly fxRates: FxRatesService,
    private readonly rulePosting: RulePostingService,
  ) {}

  /* ------------------------------ reads ----------------------------- */

  async list(
    query: ListPurchaseInvoicesQueryDto,
    scope: DataScope,
  ): Promise<PaginatedInvoices> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const { rows, total } = await this.repository.list({
      status: query.status,
      supplier_id: query.supplier_id,
      match_status: query.match_status,
      payment_status: query.payment_status,
      due_from: query.due_from,
      due_to: query.due_to,
      search: query.search,
      limit,
      offset: (page - 1) * limit,
    });

    return {
      items: rows.filter((row) => this.inScope(scope, row.branch_id)),
      total,
      page,
      limit,
    };
  }

  async get(id: string, scope: DataScope): Promise<PurchaseInvoiceDetail> {
    const detail = await this.getDetail(id);

    assertBranchInScope(scope, detail.branch_id);

    return detail;
  }

  async getMatch(
    id: string,
    scope: DataScope,
  ): Promise<{
    match_status: string;
    results: InvoiceMatchResultView[];
  }> {
    const invoice = await this.requireScoped(id, scope);

    return {
      match_status: invoice.match_status,
      results: await this.repository.findMatchResults(id),
    };
  }

  /* ------------------------------ create ---------------------------- */

  async create(
    dto: CreatePurchaseInvoiceDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    const supplier = await this.requireSupplier(dto.supplier_id);
    const prepared = await this.prepareLines(
      dto.lines,
      supplier,
      dto.invoice_date,
      dto.branch_id,
      dto.order_id,
    );

    assertBranchInScope(scope, prepared.branchId);

    const foreign = await this.applyForeignCurrency(
      prepared.lines,
      prepared.branchId,
      dto.currency_code,
      dto.exchange_rate,
      dto.invoice_date,
      dto.declared_total,
    );
    const dueDate =
      dto.due_date ??
      (await this.defaultDueDate(dto.invoice_date, supplier, prepared.orderId));
    const id = await this.insertDraft(
      {
        supplier,
        supplierInvoiceNo: dto.supplier_invoice_no,
        invoiceDate: dto.invoice_date,
        dueDate,
        notes: dto.notes,
        declaredTotal: foreign.declared,
        fx: foreign.fx,
      },
      { ...prepared, lines: foreign.lines },
      actorUserId,
    );

    return this.getDetail(id);
  }

  async createFromReceipt(
    receiptId: string,
    dto: InvoiceFromDocumentDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    const open = await this.repository.openReceiptLines({ receiptId });

    return this.createFromOpenLines(open, 'receipt', dto, actorUserId, scope);
  }

  async createFromOrder(
    orderId: string,
    dto: InvoiceFromDocumentDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    const open = await this.repository.openReceiptLines({ orderId });

    return this.createFromOpenLines(open, 'order', dto, actorUserId, scope);
  }

  private async createFromOpenLines(
    open: InvoiceReceiptLineRow[],
    source: 'receipt' | 'order',
    dto: InvoiceFromDocumentDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    if (open.length === 0) {
      throw new UnprocessableEntityException({
        code: 'NOTHING_TO_INVOICE',
        message: `There is nothing left to invoice on this ${source}.`,
      });
    }

    return this.create(
      {
        supplier_id: open[0].supplier_id,
        supplier_invoice_no: dto.supplier_invoice_no,
        invoice_date: dto.invoice_date,
        due_date: dto.due_date,
        notes: dto.notes,
        lines: open.map((line) => ({
          receipt_line_id: line.id,
          qty: new Decimal(line.qty_received)
            .minus(line.qty_returned)
            .minus(line.qty_invoiced)
            .toNumber(),
        })),
      },
      actorUserId,
      scope,
    );
  }

  /* ------------------------------ update ---------------------------- */

  async update(
    id: string,
    dto: UpdatePurchaseInvoiceDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    const current = await this.requireScoped(id, scope);
    const supplier = await this.requireSupplier(current.supplier_id);
    const invoiceDate = dto.invoice_date ?? current.invoice_date;
    const prepared = dto.lines
      ? await this.prepareLines(
          dto.lines,
          supplier,
          invoiceDate,
          current.branch_id,
          current.order_id ?? undefined,
        )
      : undefined;

    if (
      !dto.lines &&
      (dto.currency_code !== undefined || dto.exchange_rate !== undefined)
    ) {
      throw new UnprocessableEntityException({
        code: 'FX_REQUIRES_LINES',
        message:
          'Send the lines again (in the invoice currency) when the currency or the rate changes.',
      });
    }

    /* the invoice currency stays unless the caller names another one */
    const foreign = prepared
      ? await this.applyForeignCurrency(
          prepared.lines,
          prepared.branchId,
          dto.currency_code ?? current.currency_code ?? undefined,
          dto.exchange_rate ??
            (dto.currency_code === undefined && current.exchange_rate
              ? Number(current.exchange_rate)
              : undefined),
          invoiceDate,
          dto.declared_total,
        )
      : undefined;

    try {
      await this.repository.transaction(async (trx) => {
        const invoice = await this.lockInStatus(trx, id, ['draft', 'blocked']);
        const data: Record<string, unknown> = {
          /* any edit invalidates the match and an override */
          status: 'draft',
          match_status: 'not_checked',
          override_reason: null,
          override_by: null,
          updated_at: new Date(),
          updated_by: actorUserId,
        };

        if (dto.supplier_invoice_no) {
          data.supplier_invoice_no = dto.supplier_invoice_no.trim();
        }
        if (dto.invoice_date) data.invoice_date = dto.invoice_date;
        if (dto.due_date) data.due_date = dto.due_date;
        if (dto.notes !== undefined) data.notes = dto.notes.trim() || null;
        if (dto.declared_total !== undefined) {
          let declared = new Decimal(dto.declared_total);

          if (foreign?.declared !== undefined) {
            declared = new Decimal(foreign.declared);
          } else if (
            !foreign &&
            current.currency_code &&
            current.exchange_rate
          ) {
            /* a foreign-currency invoice keeps the rate it was written with */
            declared = toBookCurrency(
              dto.declared_total,
              current.exchange_rate,
            );
            data.original_declared_total = new Decimal(
              dto.declared_total,
            ).toFixed(4);
          }

          data.declared_total = declared.toFixed(4);
          data.declared_total_diff = null;
        }

        if (prepared && foreign) {
          data.currency_code = foreign.fx?.currency_code ?? null;
          data.exchange_rate = foreign.fx?.exchange_rate ?? null;
          data.exchange_rate_date = foreign.fx?.exchange_rate_date ?? null;
          data.exchange_rate_stale = foreign.fx?.stale ?? false;
          data.original_declared_total =
            foreign.fx?.original_declared_total ?? null;
        }

        if (prepared && foreign) {
          prepared.lines = foreign.lines;
          await this.repository.replaceLines(trx, id, prepared.lines);
          await this.repository.replaceInvoiceOrders(
            trx,
            id,
            prepared.orderIds,
          );
          await this.repository.replaceMatchResults(trx, id, {
            match_status: 'matched',
            blocked: false,
            results: [],
          });
          Object.assign(data, this.totals(prepared.lines), {
            order_id: prepared.orderId,
          });
        }

        if (dto.invoice_date && !dto.due_date) {
          data.due_date = await this.defaultDueDate(
            dto.invoice_date,
            supplier,
            prepared?.orderId ?? invoice.order_id,
          );
        }

        await this.repository.update(trx, id, data);
        await this.events.log(trx, {
          type: 'invoice',
          id,
          event: 'updated',
          to: 'draft',
          actorUserId,
        });
      });
    } catch (error) {
      throw this.mapDuplicate(error);
    }

    return this.getDetail(id);
  }

  /* ------------------------------ match ----------------------------- */

  async match(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    await this.requireScoped(id, scope);
    await this.runMatch(id, actorUserId, true);

    return this.getDetail(id);
  }

  async overrideMatch(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    await this.requireScoped(id, scope);

    await this.repository.transaction(async (trx) => {
      const invoice = await this.lockInStatus(trx, id, ['blocked', 'draft']);

      if (invoice.match_status !== 'blocked') {
        throw new ConflictException({
          code: 'INVOICE_NOT_BLOCKED',
          message: 'Only an invoice whose match is blocked can be overridden.',
          match_status: invoice.match_status,
        });
      }

      await this.repository.update(trx, id, {
        status: 'draft',
        match_status: 'overridden',
        override_reason: reason.trim(),
        override_by: actorUserId,
        updated_at: new Date(),
        updated_by: actorUserId,
      });
      await this.events.log(trx, {
        type: 'invoice',
        id,
        event: 'match_overridden',
        from: invoice.status,
        to: 'draft',
        note: reason,
        actorUserId,
      });
    });

    return this.getDetail(id);
  }

  /*
   * Runs the match in its own transaction and stores it. Returns true
   * when the invoice is blocked (setting on and outside tolerance).
   */
  private async runMatch(
    id: string,
    actorUserId: string,
    force: boolean,
  ): Promise<boolean> {
    const settings = await this.settings.get();

    return this.repository.transaction(async (trx) => {
      const invoice = await this.lockInStatus(trx, id, ['draft', 'blocked']);

      if (invoice.match_status === 'overridden' && !force) return false;

      const lines = await this.repository.findLines(id, trx);

      if (lines.length === 0) throw this.noLines();

      const outcome = await this.matcher.evaluate(trx, lines);

      /*
       * FR-PUR-010 — the lines must add up to the total printed on the
       * supplier's invoice, within the tolerance (percent or fixed amount).
       */
      let declaredDiff: string | null = null;

      if (
        invoice.declared_total !== null &&
        invoice.declared_total !== undefined
      ) {
        const check = checkDeclaredTotal(
          invoice.total,
          invoice.declared_total,
          settings.price_tolerance_pct,
          settings.tolerance_amount,
        );

        declaredDiff = check.difference;

        if (!check.within) {
          outcome.blocked = true;
          outcome.match_status = 'blocked';
        }
      }

      const blocked = outcome.blocked && settings.block_unmatched_invoice;
      const status: InvoiceStatus = blocked ? 'blocked' : 'draft';

      await this.repository.replaceMatchResults(trx, id, outcome);
      await this.repository.update(trx, id, {
        status,
        match_status: outcome.match_status,
        declared_total_diff: declaredDiff,
        override_reason: null,
        override_by: null,
      });
      await this.events.log(trx, {
        type: 'invoice',
        id,
        event: 'matched',
        from: invoice.status,
        to: status,
        note: outcome.match_status,
        actorUserId,
      });

      return blocked;
    });
  }

  private async assertMatchPasses(
    id: string,
    actorUserId: string,
  ): Promise<void> {
    if (await this.runMatch(id, actorUserId, false)) {
      const head = await this.repository.findById(id);

      throw new ConflictException({
        code: 'INVOICE_BLOCKED',
        message:
          'The invoice is outside the match tolerance. Fix it or override the match with a reason.',
        /* P2: the declared-total reason is visible even when no line failed */
        declared_total_diff: head?.declared_total_diff ?? null,
        match_results: await this.repository.findMatchResults(id),
      });
    }
  }

  /* ------------------------------ submit / approve ------------------ */

  async submit(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    await this.requireScoped(id, scope);

    if (
      !(await this.approvals.requiresApproval(
        this.repository.db,
        'pur_invoice',
      ))
    ) {
      throw new UnprocessableEntityException({
        code: 'APPROVAL_NOT_REQUIRED',
        message:
          'Supplier invoices need no approval: post the invoice directly.',
      });
    }

    await this.assertMatchPasses(id, actorUserId);

    await this.repository.transaction(async (trx) => {
      const invoice = await this.lockInStatus(trx, id, ['draft']);

      await this.repository.update(trx, id, {
        status: 'pending_approval',
        submitted_at: new Date(),
        submitted_by: actorUserId,
        rejected_reason: null,
      });
      await this.events.log(trx, {
        type: 'invoice',
        id,
        event: 'submitted',
        from: invoice.status,
        to: 'pending_approval',
        actorUserId,
      });
    });

    return this.getDetail(id);
  }

  /*
   * APR — the click is the signature; the last level posts the invoice.
   */
  async approve(
    id: string,
    actor: ApprovalActor,
    note: string | null,
  ): Promise<PurchaseInvoiceDetail> {
    await this.repository.transaction(async (trx) => {
      const invoice = await this.lockInStatus(trx, id, ['pending_approval']);
      const result = await this.approvals.sign(
        trx,
        this.approvalDocument(invoice),
        actor,
        'approved',
        note,
        { forbidSelfInPermissionMode: false },
      );

      await this.events.log(trx, {
        type: 'invoice',
        id,
        event: 'approved',
        note: `level ${result.level_no}/${result.total_levels}${note ? ` — ${note}` : ''}`,
        actorUserId: actor.userId,
      });

      if (result.is_final) {
        await this.postInTrx(trx, invoice, actor.userId);
      }
    });

    return this.getDetail(id);
  }

  async reject(
    id: string,
    actor: ApprovalActor,
    reason: string,
  ): Promise<PurchaseInvoiceDetail> {
    await this.repository.transaction(async (trx) => {
      const invoice = await this.lockInStatus(trx, id, ['pending_approval']);

      await this.approvals.sign(
        trx,
        this.approvalDocument(invoice),
        actor,
        'rejected',
        reason,
        { forbidSelfInPermissionMode: false },
      );
      await this.repository.update(trx, id, {
        status: 'draft',
        rejected_reason: reason.trim(),
        submitted_at: null,
        submitted_by: null,
      });
      await this.events.log(trx, {
        type: 'invoice',
        id,
        event: 'rejected',
        from: 'pending_approval',
        to: 'draft',
        note: reason,
        actorUserId: actor.userId,
      });
    });

    return this.getDetail(id);
  }

  /* ------------------------------ post ------------------------------ */

  async post(
    id: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    await this.requireScoped(id, scope);

    if (
      await this.approvals.requiresApproval(this.repository.db, 'pur_invoice')
    ) {
      throw new UnprocessableEntityException({
        code: 'APPROVAL_REQUIRED',
        message:
          'Supplier invoices need approval: submit the invoice, the last approval posts it.',
      });
    }

    await this.assertMatchPasses(id, actorUserId);

    await this.repository.transaction(async (trx) => {
      const invoice = await this.lockInStatus(trx, id, ['draft']);

      await this.postInTrx(trx, invoice, actorUserId);
    });

    return this.getDetail(id);
  }

  private async postInTrx(
    trx: Knex.Transaction,
    invoice: PurchaseInvoiceRow,
    actorUserId: string,
  ): Promise<void> {
    const settings = await this.settings.get();
    const lines = await this.repository.findLines(invoice.id, trx);

    if (lines.length === 0) throw this.noLines();

    const supplier = await this.repository.findSupplier(
      invoice.supplier_id,
      trx,
    );

    if (!supplier) throw this.supplierNotFound();

    /*
     * Lock the receipt and order lines: two invoices cannot take the
     * same received quantity.
     */
    const receiptLines = new Map<string, InvoiceReceiptLineRow>(
      (
        await this.repository.findReceiptLines(
          [
            ...new Set(
              lines
                .map((line) => line.receipt_line_id)
                .filter((v): v is string => Boolean(v)),
            ),
          ],
          trx,
          true,
        )
      ).map((row) => [row.id, row]),
    );
    const orderLineIds = [
      ...new Set(
        lines
          .map((line) => line.order_line_id)
          .filter((v): v is string => Boolean(v)),
      ),
    ];
    const orderLines = await this.repository.findOrderLines(
      orderLineIds,
      trx,
      true,
    );
    const qtyTolerance = new Decimal(settings.qty_tolerance_pct);
    const taken = new Map<string, Decimal>();

    for (const line of lines) {
      if (!line.receipt_line_id) continue;

      const receiptLine = receiptLines.get(line.receipt_line_id);

      if (!receiptLine || receiptLine.receipt_status !== 'posted') {
        throw new UnprocessableEntityException({
          code: 'RECEIPT_NOT_POSTED',
          message: 'A line points to a goods receipt that is not posted.',
          line_no: line.line_no,
        });
      }

      const total = (taken.get(receiptLine.id) ?? new Decimal(0))
        .plus(line.qty)
        .plus(line.free_qty);
      const available = new Decimal(receiptLine.qty_received)
        .minus(receiptLine.qty_returned)
        .minus(receiptLine.qty_invoiced);

      if (
        total.gt(
          available.plus(available.abs().times(qtyTolerance).dividedBy(100)),
        )
      ) {
        throw new ConflictException({
          code: 'QTY_EXCEEDS_RECEIVED',
          message:
            'The invoiced quantity exceeds the received quantity still to invoice.',
          line_no: line.line_no,
          qty_available: available.toFixed(4),
          qty_invoiced_now: total.toFixed(4),
        });
      }

      taken.set(receiptLine.id, total);
    }

    /* amounts */
    let taxTotal = new Decimal(0);
    let varianceTotal = new Decimal(0);
    const expenseByAccount = new Map<string, Decimal>();
    const freeAdjustments: FreeAdjustment[] = [];

    for (const line of lines) {
      taxTotal = taxTotal.plus(line.tax_amount);

      if (line.receipt_line_id) {
        const receiptLine = receiptLines.get(
          line.receipt_line_id,
        ) as InvoiceReceiptLineRow;
        const variance = new Decimal(line.unit_price)
          .minus(receiptLine.unit_cost)
          .times(line.qty)
          .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

        varianceTotal = varianceTotal.plus(variance);
        await this.repository.updateLine(trx, line.id, {
          received_unit_cost: receiptLine.unit_cost,
          price_variance: variance.toFixed(4),
        });

        /*
         * Free goods: the receipt booked every unit at the receipt cost,
         * but the supplier is paid only for the paid units. The excess
         * comes off the stock that is still on hand and off cost of sales
         * for what was already used.
         */
        const freeQty = new Decimal(line.free_qty);

        if (freeQty.gt(0)) {
          freeAdjustments.push(
            await this.splitFreeAdjustment(
              trx,
              line.id,
              receiptLine,
              new Decimal(line.qty).plus(freeQty),
              freeQty
                .times(receiptLine.unit_cost)
                .toDecimalPlaces(4, Decimal.ROUND_HALF_UP),
            ),
          );
        }
      } else if (line.expense_account_id) {
        expenseByAccount.set(
          line.expense_account_id,
          (
            expenseByAccount.get(line.expense_account_id) ?? new Decimal(0)
          ).plus(line.net_amount),
        );
      }
    }

    /* journal entry (debit positive) */
    const bookId = invoice.branch_id;
    const signed = new Map<string, Decimal>();
    const add = (accountId: string, amount: Decimal): void => {
      if (!amount.isZero()) {
        signed.set(
          accountId,
          (signed.get(accountId) ?? new Decimal(0)).plus(amount),
        );
      }
    };

    await this.books.ensureBook(trx, bookId);

    if (!taxTotal.isZero()) {
      add(
        await this.mappings.resolveAccountId('input_vat', bookId, trx),
        taxTotal,
      );
    }
    if (!varianceTotal.isZero()) {
      add(
        await this.mappings.resolveAccountId(
          'inventory_adjustment',
          bookId,
          trx,
        ),
        varianceTotal,
      );
    }
    for (const [accountId, amount] of expenseByAccount) add(accountId, amount);

    for (const adjustment of freeAdjustments) {
      const klass = adjustment.accounting_class;

      add(
        await this.mappings.resolveAccountId(
          INVENTORY_KEY_BY_CLASS[klass],
          bookId,
          trx,
        ),
        adjustment.inventory_amount.negated(),
      );
      add(
        await this.mappings.resolveAccountId(
          COGS_KEY_BY_CLASS[klass],
          bookId,
          trx,
        ),
        adjustment.cogs_amount.negated(),
      );
    }

    let journalEntryId: string | null = null;

    if (signed.size > 0) {
      const others = [...signed.values()].reduce(
        (sum, v) => sum.plus(v),
        new Decimal(0),
      );
      const supplierAccountId =
        await this.supplierAccounts.requireSupplierAccount(
          trx,
          {
            id: supplier.id,
            name: supplier.name,
            payable_account_id: supplier.payable_account_id,
          },
          bookId,
          actorUserId,
        );

      add(supplierAccountId, others.negated());

      const description = `${invoice.invoice_number} — ${supplier.name} (${invoice.supplier_invoice_no})`;
      const entryLines: PostingLineInput[] = [];

      for (const [accountId, amount] of signed) {
        if (amount.isZero()) continue;

        entryLines.push(
          amount.gt(0)
            ? {
                account_id: accountId,
                branch_id: bookId,
                debit: amount.toFixed(4),
                description,
              }
            : {
                account_id: accountId,
                branch_id: bookId,
                credit: amount.abs().toFixed(4),
                description,
              },
        );
      }

      if (entryLines.length > 0) {
        /*
         * Z1_GLUE: goods-only invoices may be posted through a configurable rule
         * (event pur.invoice, switch posting_rules_enabled). The supplier line
         * of the rule uses the mapping key accounts_payable, which resolves to
         * THIS supplier's own account.
         */
        const byRule =
          expenseByAccount.size === 0 && freeAdjustments.length === 0
            ? await this.rulePosting.tryPost(
                trx,
                {
                  event_key: 'pur.invoice',
                  book_branch_id: bookId,
                  entry_date: invoice.invoice_date.slice(0, 10),
                  entry_type: 'purchase',
                  description,
                  source_module: PUR_SOURCE_MODULE,
                  source_event_id: invoice.id,
                  amounts: {
                    tax: taxTotal.toFixed(4),
                    variance: varianceTotal.abs().toFixed(4),
                    expense: '0.0000',
                    total: others.abs().toFixed(4),
                  },
                  context: {
                    variance_direction: varianceTotal.isZero()
                      ? 'none'
                      : varianceTotal.gt(0)
                        ? 'debit'
                        : 'credit',
                  },
                  account_overrides: { accounts_payable: supplierAccountId },
                },
                actorUserId,
              )
            : null;
        const entry =
          byRule ??
          (await this.postingService.postEntry(
            trx,
            {
              entry_date: invoice.invoice_date.slice(0, 10),
              entry_type: 'purchase',
              description,
              source_module: PUR_SOURCE_MODULE,
              source_event_id: invoice.id,
              amounts_in: 'branch_currency',
              lines: entryLines,
            },
            actorUserId,
          ));

        journalEntryId = entry.id;
      }
    }

    for (const adjustment of freeAdjustments) {
      await this.recordFreeAdjustment(
        trx,
        invoice.id,
        adjustment,
        journalEntryId,
      );
    }

    /* the quantities now invoiced: the paid and the free goods */
    for (const line of lines) {
      const invoicedQty = new Decimal(line.qty).plus(line.free_qty).toFixed(4);

      if (line.receipt_line_id) {
        await this.repository.addReceiptLineInvoiced(
          trx,
          line.receipt_line_id,
          invoicedQty,
        );
      }
      if (line.order_line_id) {
        await this.repository.addOrderLineInvoiced(
          trx,
          line.order_line_id,
          invoicedQty,
        );
      }
    }

    await this.repository.update(trx, invoice.id, {
      status: 'posted',
      journal_entry_id: journalEntryId,
      price_variance_total: varianceTotal.toFixed(4),
      posted_at: new Date(),
      posted_by: actorUserId,
    });

    for (const orderId of new Set(orderLines.map((row) => row.order_id))) {
      await this.orderStatus.recompute(trx, orderId, actorUserId);
    }

    await this.events.log(trx, {
      type: 'invoice',
      id: invoice.id,
      event: 'posted',
      from: invoice.status,
      to: 'posted',
      actorUserId,
    });
  }

  /* ------------------------------ cancel / reverse ------------------ */

  async cancel(
    id: string,
    reason: string,
    actorUserId: string,
    scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    await this.requireScoped(id, scope);

    await this.repository.transaction(async (trx) => {
      const invoice = await this.lockInStatus(trx, id, ['draft', 'blocked']);

      await this.repository.update(trx, id, {
        status: 'cancelled',
        cancelled_at: new Date(),
        cancelled_by: actorUserId,
        cancel_reason: reason.trim(),
      });
      await this.events.log(trx, {
        type: 'invoice',
        id,
        event: 'cancelled',
        from: invoice.status,
        to: 'cancelled',
        note: reason,
        actorUserId,
      });
    });

    return this.getDetail(id);
  }

  /*
   * Reverses the journal entry (acc.journal-entry.void is checked there)
   * and gives the invoiced quantities back.
   */
  async reverse(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<PurchaseInvoiceDetail> {
    const actorUserId = user.claims.sub;

    await this.requireScoped(id, scope);

    const before = await this.repository.transaction(async (trx) => {
      const invoice = await this.lockInStatus(trx, id, ['posted']);

      if (
        new Decimal(invoice.paid_amount).gt(0) ||
        (await this.repository.countLivePayments(trx, id)) > 0
      ) {
        throw new ConflictException({
          code: 'INVOICE_HAS_PAYMENTS',
          message: 'Void the payments of this invoice before reversing it.',
          paid_amount: invoice.paid_amount,
        });
      }

      if (new Decimal(invoice.credited_amount).gt(0)) {
        throw new ConflictException({
          code: 'INVOICE_HAS_RETURNS',
          message:
            'Goods of this invoice were returned to the supplier; the credit is applied to it, so it cannot be reversed.',
          credited_amount: invoice.credited_amount,
        });
      }

      return invoice;
    });

    if (before.journal_entry_id) {
      await this.journalEntries.reverseEntry(
        before.journal_entry_id,
        { reason: `Reversal of ${before.invoice_number}: ${reason.trim()}` },
        user,
      );
    }

    await this.repository.transaction(async (trx) => {
      const invoice = await this.lockInStatus(trx, id, ['posted']);
      const lines = await this.repository.findLines(id, trx);
      const orderLineIds = [
        ...new Set(
          lines
            .map((line) => line.order_line_id)
            .filter((v): v is string => Boolean(v)),
        ),
      ];
      const orderLines = await this.repository.findOrderLines(
        orderLineIds,
        trx,
        true,
      );

      for (const line of lines) {
        const negated = new Decimal(line.qty)
          .plus(line.free_qty)
          .negated()
          .toFixed(4);

        if (line.receipt_line_id) {
          await this.repository.addReceiptLineInvoiced(
            trx,
            line.receipt_line_id,
            negated,
          );
        }
        if (line.order_line_id) {
          await this.repository.addOrderLineInvoiced(
            trx,
            line.order_line_id,
            negated,
          );
        }
      }

      await this.restoreFreeAdjustments(trx, id);
      await this.repository.update(trx, id, {
        status: 'reversed',
        reversed_at: new Date(),
        reversed_by: actorUserId,
        reverse_reason: reason.trim(),
      });

      for (const orderId of new Set(orderLines.map((row) => row.order_id))) {
        await this.orderStatus.recompute(trx, orderId, actorUserId);
      }

      await this.events.log(trx, {
        type: 'invoice',
        id,
        event: 'reversed',
        from: invoice.status,
        to: 'reversed',
        note: reason,
        actorUserId,
      });
    });

    return this.getDetail(id);
  }

  /* ------------------------------ free goods ------------------------ */

  /*
   * Splits the cost of the free units between the stock still on hand
   * in the receiving warehouse (credit inventory) and what was already
   * used (credit cost of sales).
   */
  private async splitFreeAdjustment(
    trx: Knex.Transaction,
    lineId: string,
    receiptLine: InvoiceReceiptLineRow,
    totalQty: Decimal,
    adjustment: Decimal,
  ): Promise<FreeAdjustment> {
    const stock = await trx('inv_stock_movements')
      .withSchema('app')
      .where({
        item_id: receiptLine.item_id,
        warehouse_id: receiptLine.receipt_warehouse_id,
      })
      .sum<{ total: string | null }[]>({ total: 'qty_signed' })
      .first();
    const item = await trx('inv_items')
      .withSchema('app')
      .where({ id: receiptLine.item_id })
      .first<{ accounting_class: string | null } | undefined>(
        'accounting_class',
      );
    const onHand = Decimal.max(new Decimal(stock?.total ?? 0), 0);
    const remaining = Decimal.min(totalQty, onHand);
    const inventoryPart = adjustment
      .times(remaining)
      .div(totalQty)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

    return {
      line_id: lineId,
      item_id: receiptLine.item_id,
      accounting_class: (ACCOUNTING_CLASSES as readonly string[]).includes(
        item?.accounting_class ?? '',
      )
        ? (item?.accounting_class as AccountingClass)
        : 'food',
      total_amount: adjustment,
      inventory_amount: inventoryPart,
      cogs_amount: adjustment.minus(inventoryPart),
      qty_basis: totalQty,
    };
  }

  /* lowers the average cost of the item and keeps a record of it */
  private async recordFreeAdjustment(
    trx: Knex.Transaction,
    invoiceId: string,
    adjustment: FreeAdjustment,
    journalEntryId: string | null,
  ): Promise<void> {
    const stock = await trx('inv_stock_movements')
      .withSchema('app')
      .where({ item_id: adjustment.item_id })
      .sum<{ total: string | null }[]>({ total: 'qty_signed' })
      .first();
    const item = await trx('inv_items')
      .withSchema('app')
      .where({ id: adjustment.item_id })
      .forUpdate()
      .first<{ moving_avg_cost: string } | undefined>('moving_avg_cost');
    const before = new Decimal(item?.moving_avg_cost ?? 0);
    const onHand = new Decimal(stock?.total ?? 0);
    const after =
      onHand.gt(0) && adjustment.inventory_amount.gt(0)
        ? Decimal.max(before.minus(adjustment.inventory_amount.div(onHand)), 0)
        : before;

    await trx('inv_items')
      .withSchema('app')
      .where({ id: adjustment.item_id })
      .update({ moving_avg_cost: after.toFixed(4) });
    await trx('inv_cost_adjustments')
      .withSchema('app')
      .insert({
        item_id: adjustment.item_id,
        source_type: 'pur_invoice_free',
        source_id: invoiceId,
        source_line_id: adjustment.line_id,
        total_amount: adjustment.total_amount.toFixed(4),
        inventory_amount: adjustment.inventory_amount.toFixed(4),
        cogs_amount: adjustment.cogs_amount.toFixed(4),
        qty_basis: adjustment.qty_basis.toFixed(4),
        avg_before: before.toFixed(4),
        avg_after: after.toFixed(4),
        journal_entry_id: journalEntryId,
      });
    await this.repository.updateLine(trx, adjustment.line_id, {
      free_cost_adjustment: adjustment.total_amount.toFixed(4),
    });
  }

  /* an invoice reversal gives the average cost back */
  private async restoreFreeAdjustments(
    trx: Knex.Transaction,
    invoiceId: string,
  ): Promise<void> {
    const rows = await trx('inv_cost_adjustments')
      .withSchema('app')
      .where({ source_id: invoiceId })
      .whereNull('reversed_at')
      .select<{ id: string; item_id: string; inventory_amount: string }[]>(
        'id',
        'item_id',
        'inventory_amount',
      );

    for (const row of rows) {
      const stock = await trx('inv_stock_movements')
        .withSchema('app')
        .where({ item_id: row.item_id })
        .sum<{ total: string | null }[]>({ total: 'qty_signed' })
        .first();
      const onHand = new Decimal(stock?.total ?? 0);

      if (onHand.gt(0) && new Decimal(row.inventory_amount).gt(0)) {
        const give = new Decimal(row.inventory_amount).div(onHand);

        await trx.raw(
          `UPDATE app.inv_items
              SET moving_avg_cost = moving_avg_cost + ?::numeric
            WHERE id = ?`,
          [give.toFixed(4), row.item_id],
        );
      }

      await trx('inv_cost_adjustments')
        .withSchema('app')
        .where({ id: row.id })
        .update({ reversed_at: new Date() });
    }
  }

  /* ------------------------------ helpers --------------------------- */

  private inScope(scope: DataScope, branchId: string): boolean {
    try {
      assertBranchInScope(scope, branchId);

      return true;
    } catch {
      return false;
    }
  }

  private async getDetail(id: string): Promise<PurchaseInvoiceDetail> {
    const view = await this.repository.findView(id);

    if (!view) throw this.notFound();

    const [lines, matchResults, payments, events, approval] = await Promise.all(
      [
        this.repository.findLineViews(id),
        this.repository.findMatchResults(id),
        this.repository.findPayments(id),
        this.events.list('invoice', id),
        this.approvals.describe(
          this.repository.db,
          this.approvalDocument(view),
          view.status === 'pending_approval',
        ),
      ],
    );

    return {
      ...view,
      lines,
      match_results: matchResults,
      payments,
      approval,
      events,
    };
  }

  private approvalDocument(invoice: PurchaseInvoiceRow): ApprovalDocument {
    return {
      type: 'pur_invoice',
      id: invoice.id,
      number: invoice.invoice_number,
      branchId: invoice.branch_id,
      requesterIds: [invoice.created_by, invoice.submitted_by],
    };
  }

  private async requireScoped(
    id: string,
    scope: DataScope,
  ): Promise<PurchaseInvoiceRow> {
    const invoice = await this.repository.findById(id);

    if (!invoice) throw this.notFound();

    assertBranchInScope(scope, invoice.branch_id);

    return invoice;
  }

  private async lockInStatus(
    trx: Knex.Transaction,
    id: string,
    allowed: InvoiceStatus[],
  ): Promise<PurchaseInvoiceRow> {
    const invoice = await this.repository.lockById(trx, id);

    if (!invoice) throw this.notFound();

    if (!allowed.includes(invoice.status)) {
      throw new ConflictException({
        code: 'INVALID_INVOICE_STATUS',
        message: `Not allowed while the invoice is ${invoice.status}.`,
        status: invoice.status,
        allowed_statuses: allowed,
      });
    }

    return invoice;
  }

  private async requireSupplier(id: string): Promise<InvoiceSupplierRow> {
    const supplier = await this.repository.findSupplier(id);

    if (!supplier) throw this.supplierNotFound();

    if (supplier.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'SUPPLIER_NOT_ACTIVE',
        message: `The supplier is ${supplier.status}.`,
        status: supplier.status,
      });
    }

    return supplier;
  }

  private async defaultDueDate(
    invoiceDate: string,
    supplier: InvoiceSupplierRow,
    orderId: string | null | undefined,
  ): Promise<string> {
    const order = orderId
      ? await this.repository.findOrder(orderId)
      : undefined;
    const settings = await this.settings.get();
    const days =
      order?.payment_terms_days ??
      (supplier.payment_terms_days > 0
        ? supplier.payment_terms_days
        : settings.default_payment_terms_days);

    return addDays(invoiceDate, days);
  }

  private totals(lines: PreparedInvoiceLine[]): Record<string, string> {
    const subtotal = lines.reduce(
      (sum, l) => sum.plus(l.net_amount),
      new Decimal(0),
    );
    const taxTotal = lines.reduce(
      (sum, l) => sum.plus(l.tax_amount),
      new Decimal(0),
    );
    const variance = lines.reduce(
      (sum, l) => sum.plus(l.price_variance),
      new Decimal(0),
    );

    return {
      subtotal: subtotal.toFixed(4),
      tax_total: taxTotal.toFixed(4),
      total: subtotal.plus(taxTotal).toFixed(4),
      price_variance_total: variance.toFixed(4),
    };
  }

  private async insertDraft(
    header: {
      supplier: InvoiceSupplierRow;
      supplierInvoiceNo: string;
      invoiceDate: string;
      dueDate: string;
      notes?: string;
      declaredTotal?: number;
      fx?: InvoiceFx | null;
    },
    prepared: {
      lines: PreparedInvoiceLine[];
      branchId: string;
      orderId: string | null;
      orderIds: string[];
    },
    actorUserId: string,
  ): Promise<string> {
    try {
      return await this.repository.transaction(async (trx) => {
        const number = await this.numbers.next(
          trx,
          'invoice',
          prepared.branchId,
        );
        const invoice = await this.repository.insert(trx, {
          invoice_number: number,
          supplier_id: header.supplier.id,
          supplier_invoice_no: header.supplierInvoiceNo.trim(),
          branch_id: prepared.branchId,
          order_id: prepared.orderId,
          invoice_date: header.invoiceDate,
          due_date: header.dueDate,
          status: 'draft',
          match_status: 'not_checked',
          notes: header.notes?.trim() || null,
          declared_total:
            header.declaredTotal !== undefined
              ? new Decimal(header.declaredTotal).toFixed(4)
              : null,
          currency_code: header.fx?.currency_code ?? null,
          exchange_rate: header.fx?.exchange_rate ?? null,
          exchange_rate_date: header.fx?.exchange_rate_date ?? null,
          exchange_rate_stale: header.fx?.stale ?? false,
          original_declared_total: header.fx?.original_declared_total ?? null,
          ...this.totals(prepared.lines),
          created_by: actorUserId,
        });

        await this.repository.replaceLines(trx, invoice.id, prepared.lines);
        await this.repository.replaceInvoiceOrders(
          trx,
          invoice.id,
          prepared.orderIds,
        );
        await this.events.log(trx, {
          type: 'invoice',
          id: invoice.id,
          event: 'created',
          to: 'draft',
          actorUserId,
        });

        return invoice.id;
      });
    } catch (error) {
      throw this.mapDuplicate(error);
    }
  }

  private mapDuplicate(error: unknown): unknown {
    if (
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: string }).code === '23505'
    ) {
      return new ConflictException({
        code: 'DUPLICATE_SUPPLIER_INVOICE',
        message: 'This supplier already has an invoice with this number.',
      });
    }

    return error;
  }

  private async prepareLines(
    dtoLines: PurchaseInvoiceLineDto[],
    supplier: InvoiceSupplierRow,
    date: string,
    requestedBranchId: string | undefined,
    requestedOrderId: string | undefined,
  ): Promise<{
    lines: PreparedInvoiceLine[];
    branchId: string;
    orderId: string | null;
    orderIds: string[];
  }> {
    const settings = await this.settings.get();
    const receiptIds = [
      ...new Set(
        dtoLines
          .map((line) => line.receipt_line_id)
          .filter((v): v is string => Boolean(v)),
      ),
    ];
    const receiptLines = new Map<string, InvoiceReceiptLineRow>(
      (await this.repository.findReceiptLines(receiptIds)).map((row) => [
        row.id,
        row,
      ]),
    );

    for (const id of receiptIds) {
      const row = receiptLines.get(id);

      if (
        !row ||
        row.receipt_status !== 'posted' ||
        row.supplier_id !== supplier.id
      ) {
        throw new UnprocessableEntityException({
          code: 'RECEIPT_LINE_INVALID',
          message:
            'A receipt line does not exist, is not posted, or belongs to another supplier.',
          receipt_line_id: id,
        });
      }
    }

    const receiptBranches = new Set(
      [...receiptLines.values()].map((row) => row.receipt_branch_id),
    );

    if (receiptBranches.size > 1) {
      throw new UnprocessableEntityException({
        code: 'MIXED_BRANCHES',
        message: 'One invoice cannot cover receipts of different books.',
      });
    }

    const branchId =
      [...receiptBranches][0] ??
      requestedBranchId ??
      (await this.books.motherBranchId());

    if (
      requestedBranchId &&
      receiptBranches.size > 0 &&
      requestedBranchId !== branchId
    ) {
      throw new UnprocessableEntityException({
        code: 'BRANCH_MISMATCH',
        message: 'branch_id differs from the branch of the receipts.',
      });
    }

    const orderIds = new Set(
      [...receiptLines.values()]
        .map((row) => row.order_id)
        .filter((v): v is string => Boolean(v)),
    );
    let orderId: string | null = null;
    const allLinked =
      receiptLines.size > 0 &&
      [...receiptLines.values()].every((row) => row.order_id);

    if (requestedOrderId) {
      const order = await this.repository.findOrder(requestedOrderId);

      if (!order || order.supplier_id !== supplier.id) {
        throw new UnprocessableEntityException({
          code: 'ORDER_MISMATCH',
          message: 'The order does not exist or belongs to another supplier.',
        });
      }

      orderId = order.id;
    } else if (orderIds.size === 1 && allLinked) {
      orderId = [...orderIds][0];
    }

    /* FR-PUR-010 — one invoice may cover several orders of the supplier */
    if (orderId) orderIds.add(orderId);

    if (
      receiptIds.length > 0 &&
      !orderId &&
      !(allLinked && orderIds.size > 0) &&
      settings.require_po
    ) {
      throw new UnprocessableEntityException({
        code: 'PO_REQUIRED',
        message:
          'Goods invoices must reference a purchase order (purchasing settings).',
      });
    }

    /* expense accounts */
    for (const [index, line] of dtoLines.entries()) {
      if (!line.receipt_line_id) {
        if (!line.expense_account_id || line.unit_price === undefined) {
          throw new UnprocessableEntityException({
            code: 'INVOICE_LINE_INCOMPLETE',
            message:
              'A line needs a receipt_line_id (goods) or expense_account_id + unit_price (services).',
            line_no: index + 1,
          });
        }

        const account = await this.repository.findAccount(
          line.expense_account_id,
        );

        if (
          !account ||
          account.book_branch_id !== branchId ||
          !account.is_postable ||
          !account.is_active
        ) {
          throw new UnprocessableEntityException({
            code: 'INVALID_EXPENSE_ACCOUNT',
            message:
              'The account must be an active postable account of the invoice book.',
            line_no: index + 1,
          });
        }
      }
    }

    const groups = dtoLines.map(
      (line) =>
        line.tax_group_code ??
        (line.receipt_line_id
          ? receiptLines.get(line.receipt_line_id)?.tax_group_code
          : null),
    );
    this.tax.requireCodes(groups);

    const rates = await this.tax.ratesFor(groups, branchId, date.slice(0, 10));
    const prepared: PreparedInvoiceLine[] = [];

    for (const [index, line] of dtoLines.entries()) {
      const receiptLine = line.receipt_line_id
        ? receiptLines.get(line.receipt_line_id)
        : undefined;
      const group = groups[index]?.trim().toUpperCase() || null;
      const rate = group
        ? (rates.get(group) ?? new Decimal(0))
        : new Decimal(0);
      /*
       * P2: a goods line takes the receipt cost unless the supplier invoice
       * states another unit_price (price variance; the match tolerance
       * decides whether it can be posted).
       */
      const price = new Decimal(
        receiptLine
          ? (line.unit_price ?? receiptLine.unit_cost)
          : (line.unit_price ?? 0),
      );
      const free = new Decimal(line.free_qty ?? 0);

      if (free.gt(0) && !receiptLine) {
        throw new UnprocessableEntityException({
          code: 'FREE_QTY_NEEDS_RECEIPT_LINE',
          message: 'Free quantity is only for goods lines (receipt_line_id).',
          line_no: index + 1,
        });
      }

      const computed = this.tax.line(line.qty, price, rate);
      const variance = receiptLine
        ? price
            .minus(receiptLine.unit_cost)
            .times(line.qty)
            .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
        : new Decimal(0);

      prepared.push({
        receipt_line_id: receiptLine?.id ?? null,
        order_line_id: receiptLine?.order_line_id ?? null,
        item_id: receiptLine?.item_id ?? null,
        expense_account_id: receiptLine
          ? null
          : (line.expense_account_id ?? null),
        description: line.description?.trim() || null,
        uom_id: receiptLine?.uom_id ?? null,
        qty: new Decimal(line.qty).toFixed(4),
        free_qty: free.toFixed(4),
        unit_price: price.toFixed(4),
        tax_group_code: group,
        tax_rate: rate.toFixed(4),
        net_amount: computed.net.toFixed(4),
        tax_amount: computed.tax.toFixed(4),
        line_total: computed.total.toFixed(4),
        received_unit_cost: receiptLine?.unit_cost ?? null,
        price_variance: variance.toFixed(4),
      });
    }

    return { lines: prepared, branchId, orderId, orderIds: [...orderIds] };
  }

  /*
   * BR-PUR-13 — a foreign-currency invoice: the service lines and the
   * declared total are converted once into the currency of the book at
   * the rate (given, or from the FX table of the invoice date). Goods
   * lines already carry the receipt cost in the book currency.
   */
  private async applyForeignCurrency(
    lines: PreparedInvoiceLine[],
    branchId: string,
    currencyCode: string | undefined,
    exchangeRate: number | undefined,
    invoiceDate: string,
    declaredTotal: number | undefined,
  ): Promise<{
    lines: PreparedInvoiceLine[];
    declared: number | undefined;
    fx: InvoiceFx | null;
  }> {
    const currency = currencyCode?.trim().toUpperCase();
    const branch = await this.repository
      .db('branches')
      .withSchema('app')
      .select('currency_code')
      .where({ id: branchId })
      .first<{ currency_code: string | null } | undefined>();
    const bookCurrency = (branch?.currency_code ?? 'JOD').toUpperCase();

    if (!currency || currency === bookCurrency) {
      return { lines, declared: declaredTotal, fx: null };
    }

    let rate: Decimal;
    let rateDate = invoiceDate.slice(0, 10);
    let stale = false;

    if (exchangeRate !== undefined) {
      rate = new Decimal(exchangeRate);
    } else {
      const resolved = await this.fxRates.resolve(
        this.repository.db,
        currency,
        bookCurrency,
        rateDate,
      );

      if (!resolved) {
        throw new UnprocessableEntityException({
          code: 'FX_RATE_MISSING',
          message: `There is no ${currency}/${bookCurrency} exchange rate on or before ${rateDate}. Enter the rate or add it in the FX table.`,
          from_currency: currency,
          to_currency: bookCurrency,
          date: rateDate,
        });
      }

      rate = new Decimal(resolved.rate);
      rateDate = resolved.rate_date;
      stale = resolved.is_stale;
    }

    const converted: PreparedInvoiceLine[] = lines.map((line) => {
      if (line.receipt_line_id) return line;

      const price = toBookCurrency(line.unit_price, rate);
      const computed = this.tax.line(
        line.qty,
        price,
        new Decimal(line.tax_rate),
      );

      return {
        ...line,
        unit_price: price.toFixed(4),
        net_amount: computed.net.toFixed(4),
        tax_amount: computed.tax.toFixed(4),
        line_total: computed.total.toFixed(4),
      };
    });

    return {
      lines: converted,
      declared:
        declaredTotal !== undefined
          ? toBookCurrency(declaredTotal, rate).toNumber()
          : undefined,
      fx: {
        currency_code: currency,
        exchange_rate: rate.toFixed(8),
        exchange_rate_date: rateDate,
        stale,
        original_declared_total:
          declaredTotal !== undefined
            ? new Decimal(declaredTotal).toFixed(4)
            : null,
      },
    };
  }

  private noLines(): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'INVOICE_HAS_NO_LINES',
      message: 'Add at least one line to the invoice.',
    });
  }

  private supplierNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'SUPPLIER_NOT_FOUND',
      message: 'Supplier was not found.',
    });
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'PURCHASE_INVOICE_NOT_FOUND',
      message: 'Supplier invoice was not found.',
    });
  }
}
