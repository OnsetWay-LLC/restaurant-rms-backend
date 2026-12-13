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

import { CashVouchersService } from '../../accounting/cash-vouchers/cash-vouchers.service';
import { FxRatesService } from '../../accounting/fx/fx-rates.service';
import { JournalEntriesService } from '../../accounting/journal-entries/journal-entries.service';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { MappingsService } from '../../accounting/mappings/mappings.service';
import { PurchaseEventsService } from '../common/document-events.service';
import { PUR_SOURCE_MODULE } from '../common/purchasing.constants';
import { realizedFxDifference } from '../invoices/invoice-fx';
import { PurchaseInvoicesRepository } from '../invoices/purchase-invoices.repository';
import type { PurchaseInvoiceRow } from '../invoices/purchase-invoices.types';

import type { AllocatePaymentDto } from './dto/allocate-payment.dto';
import type {
  CreateSupplierPaymentDto,
  PayInvoiceDto,
} from './dto/create-supplier-payment.dto';
import type { ListSupplierPaymentsQueryDto } from './dto/list-supplier-payments-query.dto';
import type {
  PaginatedSupplierPayments,
  SupplierPaymentAllocationView,
  SupplierPaymentView,
} from './supplier-payments.types';

const APP = 'app';

interface VoucherRow {
  id: string;
  kind: string;
  party_type: string;
  party_id: string | null;
  book_branch_id: string;
  amount: string;
  entry_status: string;
}

/*
 * PUR — supplier payments. A payment is ONE payment voucher (accounting
 * cash-vouchers, Dr supplier / Cr cash) allocated to one or more posted
 * invoices through pur_invoice_payments. Everything commits together.
 */
@Injectable()
export class SupplierPaymentsService {
  constructor(
    private readonly invoices: PurchaseInvoicesRepository,
    private readonly cashVouchers: CashVouchersService,
    private readonly events: PurchaseEventsService,
    private readonly fxRates: FxRatesService,
    private readonly postingService: PostingService,
    private readonly mappings: MappingsService,
    private readonly journalEntries: JournalEntriesService,
  ) {}

  /* ------------------------------ create ---------------------------- */

  async create(
    dto: CreateSupplierPaymentDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SupplierPaymentView> {
    const actorUserId = user.claims.sub;
    const seen = new Set<string>();

    for (const allocation of dto.allocations) {
      if (seen.has(allocation.invoice_id)) {
        throw new UnprocessableEntityException({
          code: 'DUPLICATE_ALLOCATION',
          message: 'An invoice appears twice in the allocations.',
          invoice_id: allocation.invoice_id,
        });
      }

      seen.add(allocation.invoice_id);
    }

    const voucherId = await this.invoices.transaction(async (trx) => {
      const supplier = await this.invoices.findSupplier(dto.supplier_id, trx);

      if (!supplier) {
        throw new NotFoundException({
          code: 'SUPPLIER_NOT_FOUND',
          message: 'Supplier was not found.',
        });
      }

      /* lock in a stable order so two payments cannot deadlock */
      const ids = [...seen].sort();
      const locked = new Map<string, PurchaseInvoiceRow>();

      for (const id of ids) {
        const invoice = await this.invoices.lockById(trx, id);

        if (!invoice) throw this.invoiceNotFound(id);

        locked.set(id, invoice);
      }

      let total = new Decimal(0);
      const bookIds = new Set<string>();

      for (const allocation of dto.allocations) {
        const invoice = locked.get(allocation.invoice_id) as PurchaseInvoiceRow;

        assertBranchInScope(scope, invoice.branch_id);
        this.assertPayable(invoice, supplier.id, allocation.amount);
        bookIds.add(invoice.branch_id);
        total = total.plus(allocation.amount);
      }

      if (bookIds.size > 1) {
        throw new UnprocessableEntityException({
          code: 'MIXED_BRANCHES',
          message: 'One payment cannot cover invoices of different books.',
        });
      }

      const fx = await this.prepareFx(
        trx,
        [...locked.values()],
        [...bookIds][0],
        dto.voucher_date,
        dto.settlement_rate,
      );
      const voucher = await this.cashVouchers.createWithin(
        trx,
        {
          kind: 'payment',
          book_branch_id: [...bookIds][0],
          voucher_date: dto.voucher_date,
          cash_account_id: dto.cash_account_id,
          party_type: 'supplier',
          party_id: supplier.id,
          amount: total.toFixed(4),
          payment_method: dto.payment_method,
          reference: dto.reference,
          description: `Supplier payment — ${supplier.name}`,
        },
        user,
      );

      let fxTotal = new Decimal(0);

      for (const allocation of dto.allocations) {
        const invoice = locked.get(allocation.invoice_id) as PurchaseInvoiceRow;
        const realized =
          fx && invoice.exchange_rate
            ? realizedFxDifference(
                allocation.amount,
                invoice.exchange_rate,
                fx.rate,
              )
            : null;

        fxTotal = fxTotal.plus(realized?.difference ?? 0);
        await this.allocateWithin(
          trx,
          invoice,
          voucher.id,
          voucher.voucher_number,
          allocation.amount,
          actorUserId,
          realized && fx
            ? {
                settlement_rate: fx.rate.toFixed(8),
                cash_paid: realized.cash_paid.toFixed(4),
                fx_diff: realized.difference.toFixed(4),
              }
            : undefined,
        );
      }

      /* BR-PUR-13 — the realized exchange difference of the settlement */
      if (fx && !fxTotal.isZero()) {
        const bookId = [...bookIds][0];
        const gainLoss = await this.mappings.resolveAccountId(
          'fx_gain_loss',
          bookId,
          trx,
        );
        const description = `${voucher.voucher_number} — exchange difference`;
        const amount = fxTotal.abs().toFixed(4);
        const gain = fxTotal.gt(0);
        const entry = await this.postingService.postEntry(
          trx,
          {
            entry_date: dto.voucher_date,
            entry_type: 'payment',
            description,
            source_module: PUR_SOURCE_MODULE,
            source_event_id: voucher.id,
            amounts_in: 'branch_currency',
            lines: [
              gain
                ? {
                    account_id: dto.cash_account_id,
                    branch_id: bookId,
                    debit: amount,
                    description,
                  }
                : {
                    account_id: gainLoss,
                    branch_id: bookId,
                    debit: amount,
                    description,
                  },
              gain
                ? {
                    account_id: gainLoss,
                    branch_id: bookId,
                    credit: amount,
                    description,
                  }
                : {
                    account_id: dto.cash_account_id,
                    branch_id: bookId,
                    credit: amount,
                    description,
                  },
            ],
          },
          actorUserId,
        );

        await trx('pur_invoice_payments')
          .withSchema(APP)
          .where({ cash_voucher_id: voucher.id })
          .update({ fx_entry_id: entry.id });
      }

      return voucher.id;
    });

    return this.getPayment(voucherId);
  }

  /* single-invoice shortcut */
  async payInvoice(
    invoiceId: string,
    dto: PayInvoiceDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SupplierPaymentView> {
    const invoice = await this.invoices.findById(invoiceId);

    if (!invoice) throw this.invoiceNotFound(invoiceId);

    return this.create(
      {
        supplier_id: invoice.supplier_id,
        cash_account_id: dto.cash_account_id,
        voucher_date: dto.voucher_date,
        payment_method: dto.payment_method,
        reference: dto.reference,
        settlement_rate: dto.settlement_rate,
        allocations: [{ invoice_id: invoiceId, amount: dto.amount }],
      },
      user,
      scope,
    );
  }

  /* ------------------------------ allocate -------------------------- */

  /*
   * Allocates (part of) an existing posted supplier payment voucher that
   * has an unallocated remainder.
   */
  async allocate(
    invoiceId: string,
    dto: AllocatePaymentDto,
    actorUserId: string,
    scope: DataScope,
  ): Promise<SupplierPaymentView> {
    await this.invoices.transaction(async (trx) => {
      const invoice = await this.invoices.lockById(trx, invoiceId);

      if (!invoice) throw this.invoiceNotFound(invoiceId);

      assertBranchInScope(scope, invoice.branch_id);
      this.assertPayable(invoice, invoice.supplier_id, dto.amount);

      if (invoice.currency_code) {
        throw new UnprocessableEntityException({
          code: 'FX_ALLOCATE_UNSUPPORTED',
          message:
            'A foreign-currency invoice is paid through a payment (with its settlement rate), not by allocating an old voucher.',
        });
      }

      /* lock the voucher so two allocations cannot take the same remainder */
      const voucher = await this.lockVoucher(trx, dto.cash_voucher_id);

      if (
        !voucher ||
        voucher.kind !== 'payment' ||
        voucher.party_type !== 'supplier' ||
        voucher.party_id !== invoice.supplier_id ||
        voucher.book_branch_id !== invoice.branch_id
      ) {
        throw new UnprocessableEntityException({
          code: 'VOUCHER_NOT_ALLOCATABLE',
          message:
            'The voucher must be a payment voucher of this supplier, in the invoice book.',
        });
      }

      if (voucher.entry_status === 'reversed') {
        throw new ConflictException({
          code: 'VOUCHER_VOIDED',
          message: 'The payment voucher is voided.',
        });
      }

      const used = await this.allocatedOf(trx, voucher.id);
      const remainder = new Decimal(voucher.amount).minus(used);

      if (new Decimal(dto.amount).gt(remainder)) {
        throw new ConflictException({
          code: 'VOUCHER_REMAINDER_TOO_LOW',
          message:
            'The unallocated remainder of the voucher is smaller than the amount.',
          remainder: remainder.toFixed(4),
        });
      }

      const number = await trx('acc_cash_vouchers')
        .withSchema(APP)
        .where({ id: voucher.id })
        .first<{ voucher_number: string }>('voucher_number');

      await this.allocateWithin(
        trx,
        invoice,
        voucher.id,
        number?.voucher_number ?? voucher.id,
        dto.amount,
        actorUserId,
      );
    });

    return this.getPayment(dto.cash_voucher_id);
  }

  /* ------------------------------ void ------------------------------ */

  /*
   * Voids the payment voucher (reverses its entry — acc.cash-voucher.void
   * is checked there), then frees the invoices. The reversal runs in its
   * own transaction, so the two steps are not atomic; the allocation
   * rows are the source of truth and the second step is idempotent.
   */
  async void(
    voucherId: string,
    reason: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<SupplierPaymentView> {
    const live = await this.invoices
      .db('pur_invoice_payments as p')
      .withSchema(APP)
      .join('pur_invoices as i', 'i.id', 'p.invoice_id')
      .where('p.cash_voucher_id', voucherId)
      .whereNull('p.voided_at')
      .select<{ invoice_id: string; branch_id: string }[]>(
        'p.invoice_id',
        'i.branch_id',
      );

    if (live.length === 0) {
      throw new NotFoundException({
        code: 'SUPPLIER_PAYMENT_NOT_FOUND',
        message: 'No live supplier payment allocation exists for this voucher.',
      });
    }

    for (const row of live) assertBranchInScope(scope, row.branch_id);

    await this.cashVouchers.void(voucherId, { reason }, user, {
      allocationsHandled: true,
    });

    /* BR-PUR-13 — the exchange-difference entry of the payment goes too */
    const fxEntries = await this.invoices
      .db('pur_invoice_payments')
      .withSchema(APP)
      .where({ cash_voucher_id: voucherId })
      .whereNull('voided_at')
      .whereNotNull('fx_entry_id')
      .distinct<{ fx_entry_id: string }[]>('fx_entry_id');

    for (const row of fxEntries) {
      await this.journalEntries.reverseEntry(
        row.fx_entry_id,
        { reason: `Void of payment: ${reason}`.slice(0, 400) },
        user,
      );
    }

    await this.invoices.transaction(async (trx) => {
      const rows = await trx('pur_invoice_payments')
        .withSchema(APP)
        .where({ cash_voucher_id: voucherId })
        .whereNull('voided_at')
        .orderBy('invoice_id')
        .forUpdate()
        .select<{ id: string; invoice_id: string; amount: string }[]>(
          'id',
          'invoice_id',
          'amount',
        );

      for (const row of rows) {
        const invoice = await this.invoices.lockById(trx, row.invoice_id);

        await trx('pur_invoice_payments')
          .withSchema(APP)
          .where({ id: row.id })
          .update({ voided_at: new Date() });
        await this.invoices.update(trx, row.invoice_id, {
          paid_amount: Decimal.max(
            0,
            new Decimal(invoice?.paid_amount ?? 0).minus(row.amount),
          ).toFixed(4),
        });
        await this.events.log(trx, {
          type: 'invoice',
          id: row.invoice_id,
          event: 'payment_voided',
          note: `${row.amount} — ${reason}`,
          actorUserId: user.claims.sub,
        });
      }
    });

    return this.getPayment(voucherId);
  }

  /* ------------------------------ list ------------------------------ */

  async list(
    query: ListSupplierPaymentsQueryDto,
    scope: DataScope,
  ): Promise<PaginatedSupplierPayments> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const where: string[] = [
      `v.kind = 'payment'`,
      `v.party_type = 'supplier'`,
      `EXISTS (SELECT 1 FROM ${APP}.pur_invoice_payments x WHERE x.cash_voucher_id = v.id)`,
    ];
    const bindings: Knex.RawBinding[] = [];

    if (query.supplier_id) {
      where.push('v.party_id = ?');
      bindings.push(query.supplier_id);
    }
    if (query.payment_method) {
      where.push('v.payment_method = ?');
      bindings.push(query.payment_method);
    }
    if (query.from) {
      where.push('v.voucher_date >= ?');
      bindings.push(query.from);
    }
    if (query.to) {
      where.push('v.voucher_date <= ?');
      bindings.push(query.to);
    }

    const clause = where.join(' AND ');
    const rows = await this.invoices.db.raw<{
      rows: { id: string; book_branch_id: string }[];
    }>(
      `SELECT v.id, v.book_branch_id
         FROM ${APP}.acc_cash_vouchers v
        WHERE ${clause}
        ORDER BY v.voucher_date DESC, v.voucher_number DESC`,
      bindings,
    );
    const visible = rows.rows.filter((row) => {
      try {
        assertBranchInScope(scope, row.book_branch_id);

        return true;
      } catch {
        return false;
      }
    });
    const slice = visible.slice((page - 1) * limit, page * limit);
    const items = await this.viewsOf(slice.map((row) => row.id));

    return { items, total: visible.length, page, limit };
  }

  /* ------------------------------ helpers --------------------------- */

  private assertPayable(
    invoice: PurchaseInvoiceRow,
    supplierId: string,
    amount: string,
  ): void {
    if (invoice.supplier_id !== supplierId) {
      throw new UnprocessableEntityException({
        code: 'INVOICE_SUPPLIER_MISMATCH',
        message: 'The invoice belongs to another supplier.',
        invoice_id: invoice.id,
      });
    }

    if (invoice.status !== 'posted') {
      throw new ConflictException({
        code: 'INVOICE_NOT_POSTED',
        message: `Only posted invoices can be paid (this one is ${invoice.status}).`,
        invoice_id: invoice.id,
      });
    }

    const open = new Decimal(invoice.total)
      .minus(invoice.paid_amount)
      .minus(invoice.credited_amount ?? 0);

    if (new Decimal(amount).lte(0) || new Decimal(amount).gt(open)) {
      throw new ConflictException({
        code: 'OVER_PAYMENT',
        message: 'The amount exceeds what is still unpaid on the invoice.',
        invoice_id: invoice.id,
        open_amount: open.toFixed(4),
      });
    }
  }

  private async allocateWithin(
    trx: Knex.Transaction,
    invoice: PurchaseInvoiceRow,
    voucherId: string,
    voucherNumber: string,
    amount: string,
    actorUserId: string,
    fx?: { settlement_rate: string; cash_paid: string; fx_diff: string },
  ): Promise<void> {
    await trx('pur_invoice_payments')
      .withSchema(APP)
      .insert({
        invoice_id: invoice.id,
        cash_voucher_id: voucherId,
        amount: new Decimal(amount).toFixed(4),
        created_by: actorUserId,
        settlement_rate: fx?.settlement_rate ?? null,
        cash_paid: fx?.cash_paid ?? null,
        fx_diff: fx?.fx_diff ?? null,
      });
    await this.invoices.update(trx, invoice.id, {
      paid_amount: new Decimal(invoice.paid_amount).plus(amount).toFixed(4),
    });
    await this.events.log(trx, {
      type: 'invoice',
      id: invoice.id,
      event: 'payment_allocated',
      note: `${voucherNumber}: ${new Decimal(amount).toFixed(4)}`,
      actorUserId,
    });
  }

  /*
   * BR-PUR-13 — the settlement rate of a payment of foreign-currency
   * invoices. All invoices of one payment must share the currency.
   */
  private async prepareFx(
    trx: Knex.Transaction,
    invoices: PurchaseInvoiceRow[],
    bookId: string,
    voucherDate: string,
    given: string | undefined,
  ): Promise<{ rate: Decimal; currency: string } | null> {
    const currencies = new Set(
      invoices.map((invoice) => invoice.currency_code),
    );
    const foreign = invoices.filter((invoice) => invoice.currency_code);

    if (foreign.length === 0) {
      if (given !== undefined) {
        throw new UnprocessableEntityException({
          code: 'SETTLEMENT_RATE_NOT_APPLICABLE',
          message: 'settlement_rate is only for foreign-currency invoices.',
        });
      }

      return null;
    }

    if (currencies.size > 1) {
      throw new UnprocessableEntityException({
        code: 'MIXED_CURRENCIES',
        message:
          'One payment cannot cover invoices of different currencies (or a foreign and a book-currency invoice).',
      });
    }

    const currency = (foreign[0].currency_code as string).toUpperCase();

    if (given !== undefined) {
      return { rate: new Decimal(given), currency };
    }

    const branch = await trx('branches')
      .withSchema(APP)
      .select('currency_code')
      .where({ id: bookId })
      .first<{ currency_code: string | null } | undefined>();
    const bookCurrency = (branch?.currency_code ?? 'JOD').toUpperCase();
    const resolved = await this.fxRates.resolve(
      trx,
      currency,
      bookCurrency,
      voucherDate,
    );

    if (!resolved) {
      throw new UnprocessableEntityException({
        code: 'FX_RATE_MISSING',
        message: `There is no ${currency}/${bookCurrency} exchange rate on or before ${voucherDate}. Send settlement_rate or add the rate.`,
        from_currency: currency,
        to_currency: bookCurrency,
        date: voucherDate,
      });
    }

    return { rate: new Decimal(resolved.rate), currency };
  }

  private async lockVoucher(
    trx: Knex.Transaction,
    id: string,
  ): Promise<VoucherRow | undefined> {
    const result = await trx.raw<{ rows: VoucherRow[] }>(
      `SELECT v.id, v.kind, v.party_type, v.party_id, v.book_branch_id,
              v.amount::text AS amount, je.status AS entry_status
         FROM ${APP}.acc_cash_vouchers v
         JOIN ${APP}.acc_journal_entries je ON je.id = v.journal_entry_id
        WHERE v.id = ?
        FOR UPDATE OF v`,
      [id],
    );

    return result.rows[0];
  }

  private async allocatedOf(
    trx: Knex.Transaction,
    voucherId: string,
  ): Promise<Decimal> {
    const row = await trx('pur_invoice_payments')
      .withSchema(APP)
      .where({ cash_voucher_id: voucherId })
      /* Z2_FIN: money cut by a bounced cheque is dead, not free to re-allocate */
      .where((qb) => {
        void qb.whereNull('voided_at').orWhere('bounce_open', true);
      })
      .sum<{ total: string | null }[]>({ total: 'amount' });

    return new Decimal(row[0]?.total ?? 0);
  }

  private async getPayment(voucherId: string): Promise<SupplierPaymentView> {
    const [view] = await this.viewsOf([voucherId]);

    if (!view) {
      throw new NotFoundException({
        code: 'SUPPLIER_PAYMENT_NOT_FOUND',
        message: 'Supplier payment was not found.',
      });
    }

    return view;
  }

  private async viewsOf(ids: string[]): Promise<SupplierPaymentView[]> {
    if (ids.length === 0) return [];

    const marks = ids.map(() => '?').join(', ');
    const vouchers = await this.invoices.db.raw<{
      rows: Omit<
        SupplierPaymentView,
        | 'allocations'
        | 'allocated_amount'
        | 'unallocated_amount'
        | 'bounced_amount'
      >[];
    }>(
      `SELECT v.id AS voucher_id, v.voucher_number, v.voucher_date::text AS voucher_date,
              v.book_branch_id, v.party_id AS supplier_id, s.name AS supplier_name,
              v.amount::text AS amount, v.payment_method, v.reference,
              CASE WHEN ca.id IS NULL THEN NULL
                   ELSE json_build_object('id', ca.id, 'code', ca.code, 'name', ca.name) END AS cash_account,
              CASE WHEN je.status = 'reversed' THEN 'voided' ELSE 'posted' END AS status
         FROM ${APP}.acc_cash_vouchers v
         JOIN ${APP}.acc_journal_entries je ON je.id = v.journal_entry_id
         LEFT JOIN ${APP}.pur_suppliers s ON s.id = v.party_id
         LEFT JOIN ${APP}.acc_accounts ca ON ca.id = v.cash_account_id
        WHERE v.id IN (${marks})`,
      ids,
    );
    const allocations = await this.invoices.db.raw<{
      rows: (SupplierPaymentAllocationView & {
        cash_voucher_id: string;
        bounced: boolean;
      })[];
    }>(
      `SELECT p.id, p.cash_voucher_id, p.invoice_id, i.invoice_number, i.supplier_invoice_no,
              p.amount::text AS amount, (p.voided_at IS NOT NULL) AS voided,
              (p.voided_at IS NOT NULL AND p.bounce_open) AS bounced,
              p.settlement_rate::text AS settlement_rate, p.cash_paid::text AS cash_paid,
              p.fx_diff::text AS fx_diff
         FROM ${APP}.pur_invoice_payments p
         JOIN ${APP}.pur_invoices i ON i.id = p.invoice_id
        WHERE p.cash_voucher_id IN (${marks})
        ORDER BY p.created_at ASC`,
      ids,
    );
    const byId = new Map(vouchers.rows.map((row) => [row.voucher_id, row]));

    return ids
      .map((id) => byId.get(id))
      .filter((row): row is NonNullable<typeof row> => Boolean(row))
      .map((row) => {
        const own = allocations.rows.filter(
          (a) => a.cash_voucher_id === row.voucher_id,
        );
        const live = own
          .filter((a) => !a.voided)
          .reduce((sum, a) => sum.plus(a.amount), new Decimal(0));

        const dead = own
          .filter((a) => a.bounced)
          .reduce((sum, a) => sum.plus(a.amount), new Decimal(0));

        return {
          ...row,
          allocated_amount: live.toFixed(4),
          bounced_amount: dead.toFixed(4),
          unallocated_amount:
            row.status === 'voided'
              ? '0.0000'
              : Decimal.max(
                  new Decimal(row.amount).minus(live).minus(dead),
                  0,
                ).toFixed(4),
          allocations: own.map((allocation) => {
            const copy: Partial<typeof allocation> = { ...allocation };

            delete copy.cash_voucher_id;

            return copy as SupplierPaymentAllocationView;
          }),
        };
      });
  }

  private invoiceNotFound(id: string): NotFoundException {
    return new NotFoundException({
      code: 'PURCHASE_INVOICE_NOT_FOUND',
      message: 'Supplier invoice was not found.',
      invoice_id: id,
    });
  }
}
