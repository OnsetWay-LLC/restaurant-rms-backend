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
import { assertMoneyInRange } from '../../../common/validation/money-limit';

import { AccountsRepository } from '../accounts/accounts.repository';
import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';
import { DeliveryAccountsService } from '../delivery-accounts/delivery-accounts.service';
import { isValidDate } from '../fiscal/fiscal-calendar';
import { SupplierAccountsService } from '../inventory-posting/supplier-accounts.service';
import { JournalEntriesService } from '../journal-entries/journal-entries.service';
import { PostingService } from '../journal-entries/posting.service';
import { MappingsService } from '../mappings/mappings.service';
import { RulePostingService } from '../posting-rules/rule-posting.service';

import { methodAccountMismatch } from './cash-method-rules';
import { CashVouchersRepository } from './cash-vouchers.repository';
import type {
  CashVoucherKind,
  CashVoucherMethod,
  CashVoucherPartyType,
} from './cash-vouchers.types';
import type {
  CashVoucherView,
  PaginatedCashVouchers,
} from './cash-vouchers.types';
import type { CreateCashVoucherDto } from './dto/create-cash-voucher.dto';
import type { ListCashVouchersQueryDto } from './dto/list-cash-vouchers-query.dto';
import type { VoidCashVoucherDto } from './dto/void-cash-voucher.dto';

const APP = 'app';
const VIEW = 'acc.cash-voucher.view';
const CREATE = 'acc.cash-voucher.create';
const VOID = 'acc.cash-voucher.void';

/*
 * Checklist item #7 — receipt (قبض) and payment (صرف) vouchers.
 * Money at the full amount (tax included), as opposed to the stock
 * in / out vouchers that are at cost. Each voucher posts one journal
 * entry in its book; voiding reverses that entry.
 */
@Injectable()
export class CashVouchersService {
  constructor(
    private readonly repository: CashVouchersRepository,
    private readonly postingService: PostingService,
    private readonly journalEntries: JournalEntriesService,
    private readonly accountsRepository: AccountsRepository,
    private readonly access: BookAccessService,
    private readonly booksService: BooksService,
    private readonly mappingsService: MappingsService,
    private readonly supplierAccounts: SupplierAccountsService,
    private readonly deliveryAccounts: DeliveryAccountsService,
    private readonly rulePosting: RulePostingService,
  ) {}

  async create(
    dto: CreateCashVoucherDto,
    user: AuthenticatedUserContext,
  ): Promise<CashVoucherView> {
    const prepared = await this.prepare(dto, user);

    await this.repository.transaction((trx) =>
      this.insertVoucher(trx, dto, user, prepared),
    );

    return this.requireView(prepared.id);
  }

  /*
   * PUR — the same voucher inside the caller's transaction (a supplier
   * payment allocated to invoices must commit or roll back with them).
   */
  async createWithin(
    trx: Knex.Transaction,
    dto: CreateCashVoucherDto,
    user: AuthenticatedUserContext,
  ): Promise<{ id: string; voucher_number: string; book_branch_id: string }> {
    const prepared = await this.prepare(dto, user);

    return this.insertVoucher(trx, dto, user, prepared);
  }

  private async prepare(
    dto: CreateCashVoucherDto,
    user: AuthenticatedUserContext,
  ): Promise<{ id: string; bookId: string; amount: Decimal }> {
    const mother = await this.booksService.motherBranchId();
    const bookId = dto.book_branch_id ?? mother;

    this.access.assertWrite(user, CREATE, bookId, mother);

    if (!isValidDate(dto.voucher_date)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE',
        message: 'voucher_date must be a real date in YYYY-MM-DD format.',
      });
    }

    const amount = new Decimal(dto.amount);

    if (!amount.gt(0)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_AMOUNT',
        message: 'The amount must be greater than zero.',
      });
    }

    assertMoneyInRange(amount, 'amount');

    return { id: randomUUID(), bookId, amount };
  }

  private async insertVoucher(
    trx: Knex.Transaction,
    dto: CreateCashVoucherDto,
    user: AuthenticatedUserContext,
    prepared: { id: string; bookId: string; amount: Decimal },
  ): Promise<{ id: string; voucher_number: string; book_branch_id: string }> {
    const actorUserId = user.claims.sub;
    const { id, bookId, amount } = prepared;

    await this.booksService.ensureBook(trx, bookId);

    const cashAccountId = await this.requireCashAccount(
      trx,
      dto.cash_account_id,
      bookId,
      dto.payment_method,
      dto.kind,
    );
    const counter = await this.resolveCounter(trx, dto, bookId, actorUserId);
    const refund = await this.resolveRefund(trx, dto, amount);
    const number = await this.repository.nextNumber(trx, bookId, dto.kind);
    const isReceipt = dto.kind === 'receipt';
    const value = amount.toFixed(4);
    const description = dto.description?.trim() || `${number} ${counter.label}`;

    /* Z1_GLUE: a matching posting rule (switch posting_rules_enabled) replaces the two fixed lines */
    const byRule = await this.rulePosting.tryPost(
      trx,
      {
        event_key: isReceipt ? 'cash_voucher.receipt' : 'cash_voucher.payment',
        book_branch_id: bookId,
        entry_date: dto.voucher_date,
        entry_type: dto.kind,
        description,
        source_module: 'cash_voucher',
        source_event_id: id,
        amounts: { amount: value },
        context: {
          payment_method: dto.payment_method ?? null,
          party_type: dto.party_type,
        },
      },
      actorUserId,
    );
    const entry =
      byRule ??
      (await this.postingService.postEntry(
        trx,
        {
          entry_date: dto.voucher_date,
          entry_type: dto.kind,
          description,
          source_module: 'cash_voucher',
          source_event_id: id,
          amounts_in: 'branch_currency',
          lines: [
            {
              account_id: cashAccountId,
              branch_id: bookId,
              debit: isReceipt ? value : undefined,
              credit: isReceipt ? undefined : value,
              description,
            },
            {
              account_id: counter.accountId,
              branch_id: bookId,
              debit: isReceipt ? undefined : value,
              credit: isReceipt ? value : undefined,
              description,
            },
          ],
        },
        actorUserId,
      ));

    await this.repository.insert(trx, {
      id,
      voucher_number: number,
      kind: dto.kind,
      voucher_date: dto.voucher_date,
      book_branch_id: bookId,
      cash_account_id: cashAccountId,
      counter_account_id: counter.accountId,
      party_type: dto.party_type,
      party_id: counter.partyId,
      amount: value,
      payment_method: dto.payment_method ?? null,
      reference: dto.reference?.trim() || null,
      description: dto.description?.trim() || null,
      journal_entry_id: entry.id,
      source_return_id: refund.returnId,
      debit_note_id: refund.debitNoteId,
      created_by: actorUserId,
    });

    return { id, voucher_number: number, book_branch_id: bookId };
  }

  async get(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<CashVoucherView> {
    const view = await this.requireView(id);

    await this.access.assertRead(user, VIEW, view.book_branch_id);

    return view;
  }

  async list(
    query: ListCashVouchersQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<PaginatedCashVouchers> {
    const bookId =
      query.book_branch_id ?? (await this.booksService.motherBranchId());

    await this.access.assertRead(user, VIEW, bookId);

    if (query.from && query.to && query.from > query.to) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE_RANGE',
        message: '`from` must be on or before `to`.',
      });
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const result = await this.repository.list({
      book_branch_id: bookId,
      kind: query.kind,
      party_type: query.party_type,
      party_id: query.party_id,
      status: query.status,
      from: query.from,
      to: query.to,
      search: query.search,
      page,
      limit,
    });

    return { ...result, page, limit };
  }

  /*
   * Reverses the voucher's entry (today's date unless the period is
   * locked, like any reversal).
   */
  async void(
    id: string,
    dto: VoidCashVoucherDto,
    user: AuthenticatedUserContext,
    /* the supplier payment screen frees the invoices itself */
    options: { allocationsHandled?: boolean } = {},
  ): Promise<CashVoucherView> {
    const view = await this.requireView(id);
    const mother = await this.booksService.motherBranchId();

    this.access.assertWrite(user, VOID, view.book_branch_id, mother);

    /*
     * A supplier payment allocated to invoices is voided from the
     * supplier payment (POST /purchasing/payments/:voucherId/void):
     * voiding only the entry would leave the invoices marked as paid.
     */
    if (
      !options.allocationsHandled &&
      (await this.repository.hasLiveInvoiceAllocations(id))
    ) {
      throw new ConflictException({
        code: 'VOUCHER_HAS_INVOICE_ALLOCATIONS',
        message:
          'This payment is allocated to purchase invoices. Void it from the supplier payment (POST /purchasing/payments/:voucherId/void).',
        voucher_id: id,
      });
    }

    await this.journalEntries.reverseEntry(
      view.journal_entry_id,
      { reason: dto.reason },
      user,
    );

    return this.requireView(id);
  }

  /* ------------------------------ helpers ------------------------- */

  private async requireView(id: string): Promise<CashVoucherView> {
    const view = await this.repository.findView(id);

    if (!view) {
      throw new NotFoundException({
        code: 'CASH_VOUCHER_NOT_FOUND',
        message: 'Voucher was not found.',
      });
    }

    return view;
  }

  /*
   * A receipt voucher that brings back money for a supplier return:
   * the refund can never be more than what the supplier still owes
   * for that return (stock cost + the VAT reversed with it).
   */
  private async resolveRefund(
    trx: Knex.Transaction,
    dto: CreateCashVoucherDto,
    amount: Decimal,
  ): Promise<{ returnId: string | null; debitNoteId: string | null }> {
    if (!dto.source_return_id && !dto.debit_note_id) {
      return { returnId: null, debitNoteId: null };
    }

    if (dto.kind !== 'receipt' || dto.party_type !== 'supplier') {
      throw new UnprocessableEntityException({
        code: 'REFUND_LINK_INVALID',
        message:
          'source_return_id / debit_note_id are only for a receipt voucher with party_type = supplier.',
      });
    }

    let returnId = dto.source_return_id ?? null;
    let debitNoteId = dto.debit_note_id ?? null;

    if (debitNoteId) {
      const note = await trx('pur_debit_notes')
        .withSchema(APP)
        .where({ id: debitNoteId })
        .first<{ return_id: string | null } | undefined>('return_id');

      if (!note?.return_id) {
        throw new UnprocessableEntityException({
          code: 'DEBIT_NOTE_NOT_OF_RETURN',
          message: 'The debit note does not belong to a supplier return.',
        });
      }

      if (returnId && returnId !== note.return_id) {
        throw new UnprocessableEntityException({
          code: 'REFUND_LINK_MISMATCH',
          message: 'The debit note belongs to another return.',
        });
      }

      returnId = note.return_id;
    }

    const ret = await trx('pur_returns')
      .withSchema(APP)
      .where({ id: returnId })
      .forUpdate()
      .first<
        | {
            id: string;
            status: string;
            supplier_id: string;
            total: string;
            cost_amount: string | null;
            posted_tax: string | null;
          }
        | undefined
      >('id', 'status', 'supplier_id', 'total', 'cost_amount', 'posted_tax');

    if (!ret) {
      throw new NotFoundException({
        code: 'RETURN_NOT_FOUND',
        message: 'Return was not found.',
      });
    }

    if (ret.status !== 'posted') {
      throw new ConflictException({
        code: 'RETURN_NOT_POSTED',
        message: 'Only a posted return can be refunded.',
        status: ret.status,
      });
    }

    if (ret.supplier_id !== dto.party_id) {
      throw new UnprocessableEntityException({
        code: 'REFUND_SUPPLIER_MISMATCH',
        message: 'The return belongs to another supplier.',
      });
    }

    const credit =
      ret.cost_amount === null
        ? new Decimal(ret.total)
        : new Decimal(ret.cost_amount).plus(ret.posted_tax ?? 0);
    const done = await trx.raw<{ rows: { total: string }[] }>(
      `SELECT COALESCE(SUM(v.amount), 0)::text AS total
         FROM ${APP}.acc_cash_vouchers v
         JOIN ${APP}.acc_journal_entries je ON je.id = v.journal_entry_id
        WHERE v.source_return_id = ? AND je.status <> 'reversed'`,
      [ret.id],
    );
    const refundable = credit.minus(done.rows[0]?.total ?? 0);

    if (amount.gt(refundable)) {
      throw new UnprocessableEntityException({
        code: 'REFUND_EXCEEDS_CREDIT',
        message:
          'The refund is more than the supplier still owes for this return.',
        credit_amount: credit.toFixed(4),
        refunded_amount: new Decimal(done.rows[0]?.total ?? 0).toFixed(4),
        refundable_amount: Decimal.max(refundable, 0).toFixed(4),
      });
    }

    if (!debitNoteId) {
      const note = await trx('pur_debit_notes')
        .withSchema(APP)
        .where({ return_id: ret.id, status: 'posted' })
        .first<{ id: string } | undefined>('id');

      debitNoteId = note?.id ?? null;
    }

    return { returnId: ret.id, debitNoteId };
  }

  /*
   * The cash box / bank: an active postable asset account of the book.
   */
  private async requireCashAccount(
    trx: Knex.Transaction,
    accountId: string,
    bookId: string,
    method?: CashVoucherMethod | null,
    kind: CashVoucherKind = 'payment',
  ): Promise<string> {
    const [account] = await this.accountsRepository.findByIds([accountId], trx);

    if (
      !account ||
      account.book_branch_id !== bookId ||
      !account.is_postable ||
      !account.is_active ||
      account.account_type !== 'asset'
    ) {
      throw new UnprocessableEntityException({
        code: 'INVALID_CASH_ACCOUNT',
        message:
          'The cash / bank account must be an active asset account of the same book.',
      });
    }

    /* the payment method must match the kind of account (cash box / bank) */
    const mismatch = methodAccountMismatch(method, account.code, kind);

    if (mismatch) {
      throw new UnprocessableEntityException({
        code: 'PAYMENT_METHOD_ACCOUNT_MISMATCH',
        message: mismatch,
        payment_method: method,
        account_code: account.code,
      });
    }

    return account.id;
  }

  /*
   * The other side of the voucher, from the party.
   */
  private async resolveCounter(
    trx: Knex.Transaction,
    dto: CreateCashVoucherDto,
    bookId: string,
    actorUserId: string,
  ): Promise<{
    accountId: string;
    partyId: string | null;
    label: string;
  }> {
    const type: CashVoucherPartyType = dto.party_type;

    if (type === 'account') {
      if (!dto.counter_account_id) {
        throw new UnprocessableEntityException({
          code: 'COUNTER_ACCOUNT_REQUIRED',
          message: 'counter_account_id is required when party_type = account.',
        });
      }

      const [account] = await this.accountsRepository.findByIds(
        [dto.counter_account_id],
        trx,
      );

      if (
        !account ||
        account.book_branch_id !== bookId ||
        !account.is_postable ||
        !account.is_active ||
        account.id === dto.cash_account_id
      ) {
        throw new UnprocessableEntityException({
          code: 'INVALID_COUNTER_ACCOUNT',
          message:
            'The account must be an active postable account of the same book, other than the cash account.',
        });
      }

      return { accountId: account.id, partyId: null, label: account.name };
    }

    if (type === 'customer') {
      /* no customer accounts until CRM: the receivables account */
      return {
        accountId: await this.mappingsService.resolveAccountId(
          'accounts_receivable',
          bookId,
          trx,
        ),
        partyId: dto.party_id ?? null,
        label: 'Customer',
      };
    }

    if (!dto.party_id) {
      throw new UnprocessableEntityException({
        code: 'PARTY_REQUIRED',
        message: `party_id is required when party_type = ${type}.`,
      });
    }

    const party = await this.repository.partyName(trx, type, dto.party_id);

    if (!party) {
      throw new NotFoundException({
        code: 'PARTY_NOT_FOUND',
        message: 'The supplier / delivery company / employee was not found.',
      });
    }

    if (type === 'supplier') {
      return {
        accountId: await this.supplierAccounts.requireSupplierAccount(
          trx,
          { id: party.id, name: party.name, payable_account_id: null },
          bookId,
          actorUserId,
        ),
        partyId: party.id,
        label: party.name,
      };
    }

    if (type === 'delivery_provider') {
      const accounts = await this.deliveryAccounts.requireForBranch(
        trx,
        party.id,
        bookId,
        actorUserId,
      );

      return {
        accountId: accounts.receivable_account_id,
        partyId: party.id,
        label: party.name,
      };
    }

    /*
     * employee: advances account (advance paid / repaid) by default;
     * employee_purpose = salary → salaries payable (net pay paid out).
     */
    return {
      accountId: await this.mappingsService.resolveAccountId(
        dto.employee_purpose === 'salary'
          ? 'salaries_payable'
          : 'employee_advances',
        bookId,
        trx,
      ),
      partyId: party.id,
      label: party.name,
    };
  }
}
