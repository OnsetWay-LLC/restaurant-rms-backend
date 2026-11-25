import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { SalAuditService } from '../common/sal-audit.service';
import { conflict, notFound, unprocessable } from '../common/sal-errors';
import { SalIdempotencyService } from '../common/sal-idempotency.service';
import { dec, s4 } from '../common/sal-money';
import { pageOf } from '../common/sal-paging';
import type { PageResult } from '../common/sal-paging';
import { InvoiceBalanceService } from '../invoices/invoice-balance.service';
import type { InvoiceRow } from '../invoices/invoices.types';
import { APP } from '../sales.constants';

import type {
  AllocationItemDto,
  AutoMatchDto,
  CreateAllocationDto,
  ListAllocationsQueryDto,
} from './allocations.dto';

export interface AllocationRow {
  id: string;
  branch_id: string;
  receipt_voucher_id: string;
  invoice_id: string | null;
  credit_note_id: string | null;
  allocated_amount: string;
  allocation_method: string;
  allocated_by: string;
  allocated_at: Date;
  voided_at: Date | null;
  voided_by: string | null;
  void_reason: string | null;
  client_generated_id: string | null;
}

export interface AllocationResult {
  allocation_id: string;
  receipt_voucher_id: string;
  invoice_id: string;
  allocated_amount: string;
  allocation_method: string;
  voucher_remaining_balance: string;
  invoice_remaining_balance: string;
  allocated_at: Date;
}

export interface ReceiptLite {
  id: string;
  branch_id: string;
  customer_id: string;
  amount: string;
  currency_code: string;
  status: string;
  is_reversal: boolean;
  counter_mapping_key: string;
  voucher_no: string;
}

/*
 * FR-SAL-011 — payment allocation. A posted receipt voucher is spent on one
 * or more invoices of the same customer and currency; what is not spent
 * stays «on account». Rows are voided, never deleted (BR-SAL-08). The
 * receipt is locked before the invoice, always, so two allocations cannot
 * dead-lock or overspend.
 */
@Injectable()
export class AllocationsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly balances: InvoiceBalanceService,
    private readonly audit: SalAuditService,
    private readonly idem: SalIdempotencyService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ reads --------------------------- */

  async list(
    query: ListAllocationsQueryDto,
    scope: DataScope,
  ): Promise<PageResult<AllocationRow>> {
    const { page, limit } = pageOf(query);
    const base = this.db()('sal_payment_allocations as a')
      .withSchema(APP)
      .join('sal_receipt_vouchers as r', 'r.id', 'a.receipt_voucher_id');

    applyBranchScope(base, 'a.branch_id', scope);

    if (query.include_voided !== 'true') base.whereNull('a.voided_at');
    if (query.receipt_voucher_id)
      base.where('a.receipt_voucher_id', query.receipt_voucher_id);
    if (query.invoice_id) base.where('a.invoice_id', query.invoice_id);
    if (query.customer_id) base.where('r.customer_id', query.customer_id);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('a.id as count');
    const items = await base
      .clone()
      .select<AllocationRow[]>('a.*')
      .orderBy('a.allocated_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  /* what a receipt has not spent yet */
  async unallocated(
    db: Knex | Knex.Transaction,
    receiptId: string,
    amount: string,
  ): Promise<Decimal> {
    const rows = await db('sal_payment_allocations')
      .withSchema(APP)
      .where({ receipt_voucher_id: receiptId })
      .whereNull('voided_at')
      .sum<{ total: string | null }[]>('allocated_amount as total');

    return dec(amount).minus(rows[0]?.total ?? 0);
  }

  /* ----------------------------- manual --------------------------- */

  async create(
    dto: CreateAllocationDto,
    key: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<AllocationResult> {
    return this.idem.run(
      key,
      'sal.allocation.create',
      user.claims.sub,
      dto,
      () =>
        this.db().transaction(async (trx) => {
          if (dto.client_generated_id) {
            const again = await trx('sal_payment_allocations')
              .withSchema(APP)
              .where({ client_generated_id: dto.client_generated_id })
              .select<AllocationRow[]>('*')
              .first();

            if (again) return this.resultOf(trx, again);
          }

          const receipt = await this.lockReceipt(trx, dto.receipt_voucher_id);

          assertBranchInScope(scope, receipt.branch_id);

          return this.allocateWithin(
            trx,
            receipt,
            dto.invoice_id,
            dec(dto.allocated_amount),
            'manual',
            user.claims.sub,
            dto.client_generated_id ?? null,
          );
        }),
    );
  }

  /* ------------------------------ FIFO ---------------------------- */

  async autoMatch(
    dto: AutoMatchDto,
    key: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<{ allocations: AllocationResult[]; unallocated: string }> {
    return this.idem.run(key, 'sal.allocation.auto', user.claims.sub, dto, () =>
      this.db().transaction(async (trx) => {
        const receipt = await this.lockReceipt(trx, dto.receipt_voucher_id);

        assertBranchInScope(scope, receipt.branch_id);

        return this.fifoWithin(
          trx,
          receipt,
          dto.invoice_ids ?? null,
          user.claims.sub,
        );
      }),
    );
  }

  /* oldest due date first (open question 6 default), then oldest invoice */
  async fifoWithin(
    trx: Knex.Transaction,
    receipt: ReceiptLite,
    onlyInvoices: string[] | null,
    userId: string,
  ): Promise<{ allocations: AllocationResult[]; unallocated: string }> {
    const query = trx('sal_invoices')
      .withSchema(APP)
      .where({
        customer_id: receipt.customer_id,
        status: 'posted',
        currency_code: receipt.currency_code,
      })
      .whereRaw(
        'total_amount - paid_amount - credited_amount - written_off_amount > 0',
      )
      .orderBy([
        { column: 'due_date', order: 'asc' },
        { column: 'invoice_date', order: 'asc' },
        { column: 'invoice_no', order: 'asc' },
      ])
      .forUpdate();

    if (onlyInvoices) query.whereIn('id', onlyInvoices);

    const open = await query.select<InvoiceRow[]>('*');
    const results: AllocationResult[] = [];
    let left = await this.unallocated(trx, receipt.id, receipt.amount);

    for (const invoice of open) {
      if (left.lte(0)) break;

      const balance = dec(invoice.total_amount)
        .minus(invoice.paid_amount)
        .minus(invoice.credited_amount)
        .minus(invoice.written_off_amount);
      const take = Decimal.min(left, balance);

      results.push(
        await this.allocateWithin(
          trx,
          receipt,
          invoice.id,
          take,
          'fifo_auto',
          userId,
          null,
        ),
      );
      left = left.minus(take);
    }

    return { allocations: results, unallocated: s4(left) };
  }

  /* a list given when posting a receipt */
  async manyWithin(
    trx: Knex.Transaction,
    receipt: ReceiptLite,
    items: AllocationItemDto[],
    userId: string,
  ): Promise<AllocationResult[]> {
    const results: AllocationResult[] = [];

    for (const item of items) {
      results.push(
        await this.allocateWithin(
          trx,
          receipt,
          item.invoice_id,
          dec(item.amount),
          'manual',
          userId,
          null,
        ),
      );
    }

    return results;
  }

  /* ----------------------------- the rule ------------------------- */

  async allocateWithin(
    trx: Knex.Transaction,
    receipt: ReceiptLite,
    invoiceId: string,
    amount: Decimal,
    method: 'manual' | 'fifo_auto',
    userId: string,
    clientId: string | null,
  ): Promise<AllocationResult> {
    if (receipt.status !== 'posted' || receipt.is_reversal) {
      throw conflict(
        'SAL_RECEIPT_NOT_POSTED',
        'Only a posted receipt voucher can be allocated.',
        { status: receipt.status },
      );
    }

    if (receipt.counter_mapping_key !== 'accounts_receivable') {
      throw conflict(
        'SAL_RECEIPT_NOT_ALLOCATABLE',
        'This voucher type is not a payment of invoices (for example a deposit).',
      );
    }

    if (amount.lte(0)) {
      throw unprocessable(
        'SAL_ALLOCATION_AMOUNT_INVALID',
        'The amount must be greater than zero.',
      );
    }

    const invoice = await trx('sal_invoices')
      .withSchema(APP)
      .where({ id: invoiceId })
      .forUpdate()
      .select<InvoiceRow[]>('*')
      .first();

    if (!invoice)
      throw notFound('SAL_INVOICE_NOT_FOUND', 'Invoice was not found.');

    if (invoice.customer_id !== receipt.customer_id) {
      throw conflict(
        'SAL_ALLOCATION_CUSTOMER_MISMATCH',
        'The receipt and the invoice belong to different customers.',
      );
    }

    if (invoice.status !== 'posted') {
      throw conflict(
        'SAL_INVOICE_NOT_POSTED',
        'Payments are allocated to posted invoices only.',
        { status: invoice.status },
      );
    }

    if (invoice.currency_code !== receipt.currency_code) {
      throw unprocessable(
        'SAL_ALLOCATION_CURRENCY_MISMATCH',
        'A payment cannot be allocated to an invoice in another currency.',
        {
          receipt_currency: receipt.currency_code,
          invoice_currency: invoice.currency_code,
        },
      );
    }

    const voucherLeft = await this.unallocated(trx, receipt.id, receipt.amount);

    if (amount.gt(voucherLeft)) {
      throw unprocessable(
        'SAL_ALLOCATION_EXCEEDS_VOUCHER_BALANCE',
        'The amount is more than what is left of the receipt voucher.',
        {
          voucher_remaining_balance: s4(voucherLeft),
          requested_amount: s4(amount),
        },
      );
    }

    const invoiceLeft = dec(invoice.total_amount)
      .minus(invoice.paid_amount)
      .minus(invoice.credited_amount)
      .minus(invoice.written_off_amount);

    if (amount.gt(invoiceLeft)) {
      throw unprocessable(
        'SAL_ALLOCATION_EXCEEDS_INVOICE_BALANCE',
        'The amount is more than the remaining balance of the invoice.',
        {
          invoice_remaining_balance: s4(invoiceLeft),
          requested_amount: s4(amount),
        },
      );
    }

    const [row] = await trx('sal_payment_allocations')
      .withSchema(APP)
      .insert({
        branch_id: invoice.branch_id,
        receipt_voucher_id: receipt.id,
        invoice_id: invoice.id,
        allocated_amount: s4(amount),
        allocation_method: method,
        allocated_by: userId,
        client_generated_id: clientId,
      })
      .returning<AllocationRow[]>('*');

    await this.balances.refresh(trx, invoice.id);
    await this.audit.record(
      {
        customerId: receipt.customer_id,
        entityType: 'sal_payment_allocation',
        entityId: row.id,
        eventType: 'payment_allocated',
        after: {
          receipt: receipt.voucher_no,
          invoice: invoice.invoice_no,
          amount: s4(amount),
          method,
        },
        actorUserId: userId,
      },
      trx,
    );

    return {
      allocation_id: row.id,
      receipt_voucher_id: receipt.id,
      invoice_id: invoice.id,
      allocated_amount: row.allocated_amount,
      allocation_method: row.allocation_method,
      voucher_remaining_balance: s4(voucherLeft.minus(amount)),
      invoice_remaining_balance: s4(invoiceLeft.minus(amount)),
      allocated_at: row.allocated_at,
    };
  }

  /* ------------------------------ void ---------------------------- */

  async void(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<{ id: string; voided_at: Date }> {
    return this.db().transaction(async (trx) => {
      const row = await trx('sal_payment_allocations')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .select<AllocationRow[]>('*')
        .first();

      if (!row)
        throw notFound('SAL_ALLOCATION_NOT_FOUND', 'Allocation was not found.');

      assertBranchInScope(scope, row.branch_id);

      if (row.voided_at) {
        throw conflict(
          'SAL_ALLOCATION_VOIDED',
          'This allocation was already undone.',
        );
      }

      const [updated] = await trx('sal_payment_allocations')
        .withSchema(APP)
        .where({ id })
        .update({
          voided_at: trx.fn.now(),
          voided_by: user.claims.sub,
          void_reason: reason.trim(),
        })
        .returning<AllocationRow[]>('*');

      if (row.invoice_id) await this.balances.refresh(trx, row.invoice_id);

      const receipt = await trx('sal_receipt_vouchers')
        .withSchema(APP)
        .where({ id: row.receipt_voucher_id })
        .select<{ customer_id: string }[]>('customer_id')
        .first();

      await this.audit.record(
        {
          customerId: receipt?.customer_id ?? null,
          entityType: 'sal_payment_allocation',
          entityId: id,
          eventType: 'payment_unallocated',
          after: { reason: reason.trim(), amount: row.allocated_amount },
          actorUserId: user.claims.sub,
        },
        trx,
      );

      return { id, voided_at: updated.voided_at as Date };
    });
  }

  /*
   * Undo every live allocation of a receipt (void / bounced cheque), inside
   * the caller's transaction.
   */
  async voidAllOfReceipt(
    trx: Knex.Transaction,
    receiptId: string,
    reason: string,
    userId: string,
  ): Promise<void> {
    const rows = await trx('sal_payment_allocations')
      .withSchema(APP)
      .where({ receipt_voucher_id: receiptId })
      .whereNull('voided_at')
      .forUpdate()
      .select<AllocationRow[]>('*');

    for (const row of rows) {
      await trx('sal_payment_allocations')
        .withSchema(APP)
        .where({ id: row.id })
        .update({
          voided_at: trx.fn.now(),
          voided_by: userId,
          void_reason: reason,
        });
    }

    for (const invoiceId of new Set(
      rows.flatMap((r) => (r.invoice_id ? [r.invoice_id] : [])),
    )) {
      await this.balances.refresh(trx, invoiceId);
    }
  }

  /* ----------------------------- helpers -------------------------- */

  async lockReceipt(trx: Knex.Transaction, id: string): Promise<ReceiptLite> {
    const row = await trx('sal_receipt_vouchers as r')
      .withSchema(APP)
      .join('sal_voucher_types as t', 't.id', 'r.voucher_type_id')
      .where('r.id', id)
      .forUpdate('r')
      .select<ReceiptLite[]>(
        'r.id',
        'r.branch_id',
        'r.customer_id',
        'r.amount',
        'r.currency_code',
        'r.status',
        'r.is_reversal',
        'r.voucher_no',
        't.counter_mapping_key',
      )
      .first();

    if (!row)
      throw notFound('SAL_RECEIPT_NOT_FOUND', 'Receipt voucher was not found.');

    return row;
  }

  private async resultOf(
    trx: Knex.Transaction,
    row: AllocationRow,
  ): Promise<AllocationResult> {
    const receipt = await trx('sal_receipt_vouchers')
      .withSchema(APP)
      .where({ id: row.receipt_voucher_id })
      .select<{ amount: string }[]>('amount')
      .first();
    const invoice = await trx('sal_invoices')
      .withSchema(APP)
      .where({ id: row.invoice_id as string })
      .select<InvoiceRow[]>('*')
      .first();
    const voucherLeft = await this.unallocated(
      trx,
      row.receipt_voucher_id,
      receipt?.amount ?? '0',
    );

    return {
      allocation_id: row.id,
      receipt_voucher_id: row.receipt_voucher_id,
      invoice_id: row.invoice_id as string,
      allocated_amount: row.allocated_amount,
      allocation_method: row.allocation_method,
      voucher_remaining_balance: s4(voucherLeft),
      invoice_remaining_balance: invoice
        ? s4(
            dec(invoice.total_amount)
              .minus(invoice.paid_amount)
              .minus(invoice.credited_amount)
              .minus(invoice.written_off_amount),
          )
        : '0.0000',
      allocated_at: row.allocated_at,
    };
  }
}
