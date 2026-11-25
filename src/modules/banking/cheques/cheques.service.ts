import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { JournalEntriesService } from '../../accounting/journal-entries/journal-entries.service';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import type {
  BankAccountRow,
  ChequeBookRow,
  ChequeHistoryRow,
  IssuedChequeRow,
  IssuedChequeView,
  Paginated,
} from '../banking.types';
import {
  APP,
  BankingSupportService,
  assertDate,
  isUniqueViolation,
  positive,
} from '../common/bnk-support.service';
import type {
  CancelChequeDto,
  ClearChequeDto,
  IssueChequeDto,
  ListChequesQueryDto,
  RescheduleChequeDto,
  StopPaymentDto,
} from '../dto/cheques.dto';

const VIEW = 'chq.check.view';
const ISSUE = 'chq.check.create';
const CLEAR = 'chq.check.clear';
const CANCEL = 'chq.check.cancel';
const STOP = 'chq.check.stop-payment';

interface VoucherRow {
  id: string;
  voucher_number: string;
  book_branch_id: string;
  cash_account_id: string;
  party_id: string | null;
  amount: string;
  entry_status: string;
}

/*
 * FR-CHQ-002/003/008 - cheques issued to suppliers against a purchasing
 * payment (a posted supplier payment voucher paid from the cheque book's
 * bank account).
 *
 * Accounting (the supplier payment already did Dr supplier / Cr bank):
 *  - cheque dated at issue: nothing more is posted; clearing is a status.
 *  - post-dated cheque (due > issue): the bank credit is parked in the
 *    bank's "cheques payable" liability at issue (Dr bank / Cr cheques
 *    payable), so the bank balance is not reduced and the liability shows;
 *    at clearance Dr cheques payable / Cr bank (BR-CHQ-03, BR-CHQ-08).
 *  - cancel / stop payment of a post-dated cheque reverses the issue
 *    entry; the supplier payment itself is then voided from purchasing.
 */
@Injectable()
export class ChequesService {
  constructor(
    private readonly support: BankingSupportService,
    private readonly posting: PostingService,
    private readonly journalEntries: JournalEntriesService,
  ) {}

  /* ------------------------------- issue ---------------------------- */

  async issue(
    dto: IssueChequeDto,
    idempotencyKey: string,
    user: AuthenticatedUserContext,
  ): Promise<IssuedChequeView> {
    assertDate(dto.issue_date, 'issue_date');
    assertDate(dto.due_date, 'due_date');

    const amount = positive(dto.amount, 'CHQ_AMOUNT_INVALID');

    if (dto.due_date < dto.issue_date) {
      throw new UnprocessableEntityException({
        code: 'CHQ_DUE_BEFORE_ISSUE',
        message: 'due_date cannot be before issue_date.',
      });
    }

    const db = this.support.db();

    try {
      const id = await db.transaction((trx) =>
        this.issueWithin(trx, dto, amount, idempotencyKey, user),
      );

      return await this.view(await this.require(db, id));
    } catch (error) {
      if (isUniqueViolation(error)) {
        const again = await db('chq_issued_cheques')
          .withSchema(APP)
          .where({ idempotency_key: idempotencyKey })
          .select<IssuedChequeRow[]>('*')
          .first();

        if (again) return this.view(again);

        throw new ConflictException({
          code: 'CHQ_NUMBER_TAKEN',
          message: 'The cheque number was just taken. Try again.',
        });
      }

      throw error;
    }
  }

  /* N8_MISC: public so the replace action can reuse the full issue rules in its own transaction */
  async issueWithin(
    trx: Knex.Transaction,
    dto: IssueChequeDto,
    amount: Decimal,
    key: string,
    user: AuthenticatedUserContext,
  ): Promise<string> {
    const book = await trx('chq_cheque_books')
      .withSchema(APP)
      .where({ id: dto.cheque_book_id })
      .forUpdate()
      .select<ChequeBookRow[]>('*')
      .first();

    if (!book) {
      throw new NotFoundException({
        code: 'CHQ_BOOK_NOT_FOUND',
        message: 'Cheque book was not found.',
      });
    }

    const bank = await this.support.findBank(trx, book.bank_account_id, {
      forUpdate: true,
    });

    await this.support.assertWrite(user, ISSUE, bank.branch_id);

    const existing = await trx('chq_issued_cheques')
      .withSchema(APP)
      .where({ idempotency_key: key })
      .select<IssuedChequeRow[]>('*')
      .first();

    if (existing) {
      if (
        existing.payment_voucher_id !== dto.payment_voucher_id ||
        !new Decimal(existing.amount).eq(amount)
      ) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'This Idempotency-Key was used for a different operation.',
        });
      }

      return existing.id;
    }

    this.support.assertBankActive(bank);

    if (book.status === 'cancelled') {
      throw new UnprocessableEntityException({
        code: 'CHQ_BOOK_CANCELLED',
        message: 'The cheque book is cancelled.',
      });
    }

    const next = Number(book.current_no);

    if (book.status === 'exhausted' || next > Number(book.series_end_no)) {
      throw new UnprocessableEntityException({
        code: 'CHQ_BOOK_EXHAUSTED',
        message: 'The cheque book has no numbers left.',
      });
    }

    const currency = (dto.currency_code ?? bank.currency_code).toUpperCase();

    if (currency !== bank.currency_code.toUpperCase()) {
      throw new UnprocessableEntityException({
        code: 'CHQ_CURRENCY_MISMATCH',
        message: `The cheque currency must be the bank account currency (${bank.currency_code}).`,
      });
    }

    const voucher = await this.lockVoucher(trx, dto.payment_voucher_id);

    if (voucher.entry_status !== 'posted') {
      throw new ConflictException({
        code: 'CHQ_VOUCHER_VOIDED',
        message: 'The supplier payment is voided.',
      });
    }

    if (
      voucher.cash_account_id !== bank.gl_account_id ||
      voucher.book_branch_id !== bank.branch_id
    ) {
      throw new UnprocessableEntityException({
        code: 'CHQ_VOUCHER_ACCOUNT_MISMATCH',
        message:
          'The supplier payment must be paid from the GL account of the cheque book bank account.',
      });
    }

    const supplier = await trx('pur_suppliers')
      .withSchema(APP)
      .where({ id: voucher.party_id })
      .select<{ id: string; status: string }[]>('id', 'status')
      .first();

    if (!supplier || supplier.status !== 'active') {
      throw new UnprocessableEntityException({
        code: 'CHQ_SUPPLIER_INACTIVE',
        message: 'The supplier is not active.',
      });
    }

    const used = await trx('chq_issued_cheques')
      .withSchema(APP)
      .where({ payment_voucher_id: voucher.id })
      .whereNotIn('status', ['cancelled', 'bounced'])
      .sum<{ total: string | null }[]>({ total: 'amount' });

    if (new Decimal(used[0]?.total ?? 0).plus(amount).gt(voucher.amount)) {
      throw new UnprocessableEntityException({
        code: 'CHQ_EXCEEDS_PAYMENT',
        message: 'The cheques of this payment would exceed the payment amount.',
        payment_amount: new Decimal(voucher.amount).toFixed(4),
        already_covered: new Decimal(used[0]?.total ?? 0).toFixed(4),
      });
    }

    if (dto.invoice_id) {
      const allocated = await trx('pur_invoice_payments')
        .withSchema(APP)
        .where({ cash_voucher_id: voucher.id, invoice_id: dto.invoice_id })
        .whereNull('voided_at')
        .select<{ id: string }[]>('id')
        .first();

      if (!allocated) {
        throw new UnprocessableEntityException({
          code: 'CHQ_INVOICE_NOT_IN_PAYMENT',
          message: 'The invoice is not paid by this supplier payment.',
        });
      }
    }

    const postDated = dto.due_date > dto.issue_date;
    let issueEntryId: string | null = null;
    const chequeId = (
      await trx.raw<{ rows: { id: string }[] }>(
        'SELECT gen_random_uuid() AS id',
      )
    ).rows[0].id;

    if (postDated) {
      if (!bank.cheques_payable_account_id) {
        throw new UnprocessableEntityException({
          code: 'CHQ_PAYABLE_ACCOUNT_REQUIRED',
          message:
            'Set the cheques payable account on the bank account before issuing a post-dated cheque.',
        });
      }

      this.support.assertNotReconciled(bank, dto.issue_date);
      await this.support.assertPeriodOpen(trx, dto.issue_date, [
        bank.branch_id,
      ]);

      const text = `Post-dated cheque ${book.current_no} - ${voucher.voucher_number}`;
      const entry = await this.posting.postEntry(
        trx,
        {
          entry_date: dto.issue_date,
          entry_type: 'payment',
          description: text,
          source_module: 'chq',
          source_event_id: `issue:${chequeId}`,
          amounts_in: 'branch_currency',
          lines: [
            {
              account_id: bank.gl_account_id,
              branch_id: bank.branch_id,
              debit: amount.toFixed(4),
              description: text,
            },
            {
              account_id: bank.cheques_payable_account_id,
              branch_id: bank.branch_id,
              credit: amount.toFixed(4),
              description: text,
            },
          ],
        },
        user.claims.sub,
      );

      issueEntryId = entry.id;
    }

    await trx('chq_issued_cheques')
      .withSchema(APP)
      .insert({
        id: chequeId,
        cheque_book_id: book.id,
        bank_account_id: bank.id,
        cheque_no: book.current_no,
        supplier_id: supplier.id,
        payment_voucher_id: voucher.id,
        invoice_id: dto.invoice_id ?? null,
        amount: amount.toFixed(4),
        currency_code: currency,
        issue_date: dto.issue_date,
        due_date: dto.due_date,
        is_post_dated: postDated,
        status: 'pending',
        issue_entry_id: issueEntryId,
        idempotency_key: key,
        created_by: user.claims.sub,
      });

    const following = next + 1;

    await trx('chq_cheque_books')
      .withSchema(APP)
      .where({ id: book.id })
      .update({
        current_no: following,
        status: following > Number(book.series_end_no) ? 'exhausted' : 'active',
      });
    await this.history(
      trx,
      chequeId,
      null,
      'pending',
      'issued',
      null,
      issueEntryId,
      user.claims.sub,
    );
    await this.support.event(
      trx,
      'chq_issued_cheque',
      chequeId,
      'cheque.issued',
      user.claims.sub,
      {
        cheque_no: book.current_no,
        amount: amount.toFixed(4),
        post_dated: postDated,
      },
    );

    return chequeId;
  }

  /* ------------------------------- clear ---------------------------- */

  async clear(
    id: string,
    dto: ClearChequeDto,
    user: AuthenticatedUserContext,
  ): Promise<IssuedChequeView> {
    assertDate(dto.cleared_on, 'cleared_on');

    const db = this.support.db();

    await db.transaction(async (trx) => {
      const cheque = await this.lock(trx, id);
      const bank = await this.support.findBank(trx, cheque.bank_account_id, {
        forUpdate: true,
      });

      await this.support.assertWrite(user, CLEAR, bank.branch_id);

      if (cheque.status === 'cleared') return;

      this.assertPending(cheque, 'cleared');

      if (
        dto.cleared_on < cheque.issue_date ||
        dto.cleared_on > (await this.support.today(trx))
      ) {
        throw new UnprocessableEntityException({
          code: 'CHQ_CLEAR_DATE_INVALID',
          message:
            'The clearance date must be between the issue date and today.',
        });
      }

      let entryId: string | null = null;

      if (cheque.is_post_dated) {
        this.support.assertNotReconciled(bank, dto.cleared_on);
        await this.support.assertPeriodOpen(trx, dto.cleared_on, [
          bank.branch_id,
        ]);

        const text = `Cheque ${cheque.cheque_no} cleared`;
        const entry = await this.posting.postEntry(
          trx,
          {
            entry_date: dto.cleared_on,
            entry_type: 'payment',
            description: text,
            source_module: 'chq',
            source_event_id: `clear:${cheque.id}`,
            amounts_in: 'branch_currency',
            lines: [
              {
                account_id: this.payableOf(bank),
                branch_id: bank.branch_id,
                debit: new Decimal(cheque.amount).toFixed(4),
                description: text,
              },
              {
                account_id: bank.gl_account_id,
                branch_id: bank.branch_id,
                credit: new Decimal(cheque.amount).toFixed(4),
                description: text,
              },
            ],
          },
          user.claims.sub,
        );

        entryId = entry.id;
      }

      await trx('chq_issued_cheques').withSchema(APP).where({ id }).update({
        status: 'cleared',
        clear_entry_id: entryId,
        cleared_on: dto.cleared_on,
        cleared_at: trx.fn.now(),
        cleared_by: user.claims.sub,
      });
      await this.history(
        trx,
        id,
        cheque.status,
        'cleared',
        'cleared',
        dto.cleared_on,
        entryId,
        user.claims.sub,
      );
      await this.support.event(
        trx,
        'chq_issued_cheque',
        id,
        'cheque.cleared',
        user.claims.sub,
        {
          cleared_on: dto.cleared_on,
        },
      );
    });

    return this.view(await this.require(db, id));
  }

  /* --------------------------- cancel / stop ------------------------ */

  cancel(
    id: string,
    dto: CancelChequeDto,
    user: AuthenticatedUserContext,
  ): Promise<IssuedChequeView> {
    return this.close(id, user, CANCEL, 'cancelled', dto.reason, null);
  }

  /* BR-CHQ-06: pending only; a cleared cheque cannot be stopped */
  stopPayment(
    id: string,
    dto: StopPaymentDto,
    user: AuthenticatedUserContext,
  ): Promise<IssuedChequeView> {
    return this.close(
      id,
      user,
      STOP,
      'stop_payment',
      dto.reason,
      dto.bank_reference_no ?? null,
    );
  }

  private async close(
    id: string,
    user: AuthenticatedUserContext,
    permission: string,
    event: 'cancelled' | 'stop_payment',
    reason: string,
    bankRef: string | null,
  ): Promise<IssuedChequeView> {
    const db = this.support.db();
    const cheque = await this.require(db, id);
    const bank = await this.support.findBank(db, cheque.bank_account_id);

    await this.support.assertWrite(user, permission, bank.branch_id);

    if (cheque.status === 'cancelled') return this.view(cheque);

    this.assertPending(cheque, 'cancelled');

    if (cheque.issue_entry_id) {
      this.support.assertNotReconciled(bank, cheque.issue_date);
    }

    /* the reversal runs in its own transaction; a retry skips it */
    if (cheque.issue_entry_id) {
      const entry = await db('acc_journal_entries')
        .withSchema(APP)
        .where({ id: cheque.issue_entry_id })
        .select<{ status: string }[]>('status')
        .first();

      if (entry && entry.status !== 'reversed') {
        await this.journalEntries.reverseEntry(
          cheque.issue_entry_id,
          {
            reason:
              `Cheque ${cheque.cheque_no} ${event === 'stop_payment' ? 'stop payment' : 'cancelled'}: ${reason}`.slice(
                0,
                400,
              ),
          },
          user,
        );
      }
    }

    await db.transaction(async (trx) => {
      const locked = await this.lock(trx, id);

      if (locked.status === 'cancelled') return;

      this.assertPending(locked, 'cancelled');
      await trx('chq_issued_cheques')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'cancelled',
          cancelled_at: trx.fn.now(),
          cancelled_by: user.claims.sub,
          cancel_reason: reason,
          stop_payment_reason: event === 'stop_payment' ? reason : null,
          stop_payment_bank_ref: bankRef,
          stopped_at: event === 'stop_payment' ? trx.fn.now() : null,
          stopped_by: event === 'stop_payment' ? user.claims.sub : null,
        });
      await this.history(
        trx,
        id,
        'pending',
        'cancelled',
        event,
        reason,
        null,
        user.claims.sub,
      );
      await this.support.event(
        trx,
        'chq_issued_cheque',
        id,
        `cheque.${event}`,
        user.claims.sub,
        { reason },
      );
    });

    return this.view(await this.require(db, id));
  }

  /* ----------------------------- reschedule ------------------------- */

  async reschedule(
    id: string,
    dto: RescheduleChequeDto,
    user: AuthenticatedUserContext,
  ): Promise<IssuedChequeView> {
    assertDate(dto.due_date, 'due_date');

    const db = this.support.db();

    await db.transaction(async (trx) => {
      const cheque = await this.lock(trx, id);
      const bank = await this.support.findBank(trx, cheque.bank_account_id);

      await this.support.assertWrite(user, ISSUE, bank.branch_id);
      this.assertPending(cheque, 'pending');

      if (dto.due_date < cheque.issue_date) {
        throw new UnprocessableEntityException({
          code: 'CHQ_DUE_BEFORE_ISSUE',
          message: 'due_date cannot be before issue_date.',
        });
      }

      if (cheque.is_post_dated !== dto.due_date > cheque.issue_date) {
        throw new UnprocessableEntityException({
          code: 'CHQ_POST_DATED_CHANGE',
          message: cheque.is_post_dated
            ? 'A post-dated cheque must keep a due date after the issue date.'
            : 'A cheque dated at issue keeps due_date equal to issue_date.',
        });
      }

      if (dto.due_date === cheque.due_date) return;

      await trx('chq_issued_cheques')
        .withSchema(APP)
        .where({ id })
        .update({ due_date: dto.due_date });
      await this.history(
        trx,
        id,
        'pending',
        'pending',
        'due_date_changed',
        `${cheque.due_date} -> ${dto.due_date}`,
        null,
        user.claims.sub,
      );
    });

    return this.view(await this.require(db, id));
  }

  /* ------------------------------- reads ---------------------------- */

  async get(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<IssuedChequeView> {
    const cheque = await this.require(this.support.db(), id);
    const bank = await this.support.findBank(
      this.support.db(),
      cheque.bank_account_id,
    );

    await this.support.assertRead(user, VIEW, bank.branch_id);

    return this.view(cheque);
  }

  async list(
    query: ListChequesQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<Paginated<IssuedChequeView>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const readable = await this.support.readableBooks(user, VIEW);
    const base = this.support
      .db()('chq_issued_cheques as c')
      .withSchema(APP)
      .join('bnk_bank_accounts as b', 'b.id', 'c.bank_account_id')
      .whereIn('b.branch_id', readable);

    if (query.bank_account_id)
      base.andWhere('c.bank_account_id', query.bank_account_id);
    if (query.supplier_id) base.andWhere('c.supplier_id', query.supplier_id);
    if (query.status) base.andWhere('c.status', query.status);
    if (query.due_from) base.andWhere('c.due_date', '>=', query.due_from);
    if (query.due_to) base.andWhere('c.due_date', '<=', query.due_to);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('c.id as count');
    const rows = await base
      .clone()
      .select<IssuedChequeRow[]>('c.*')
      .orderBy('c.due_date')
      .orderBy('c.cheque_no')
      .limit(limit)
      .offset((page - 1) * limit);

    return {
      items: await Promise.all(rows.map((row) => this.view(row))),
      total: Number(count),
      page,
      limit,
    };
  }

  /* ----------------------------- helpers ---------------------------- */

  private payableOf(bank: BankAccountRow): string {
    if (!bank.cheques_payable_account_id) {
      throw new BadRequestException({
        code: 'CHQ_PAYABLE_ACCOUNT_REQUIRED',
        message: 'The bank account has no cheques payable account.',
      });
    }

    return bank.cheques_payable_account_id;
  }

  /* BR-CHQ-04 / BR-CHQ-06 */
  private assertPending(cheque: IssuedChequeRow, target: string): void {
    if (cheque.status === 'cleared') {
      throw new ConflictException({
        code: 'CHQ_ALREADY_CLEARED',
        message: 'The cheque is already cleared.',
      });
    }

    /* N8_MISC: a cheque presented to the bank (deposited) may be cleared */
    if (cheque.status === 'deposited' && target === 'cleared') return;

    if (cheque.status !== 'pending') {
      throw new ConflictException({
        code: 'CHQ_INVALID_TRANSITION',
        message: `A ${cheque.status} cheque cannot move to ${target}.`,
      });
    }
  }

  private async history(
    trx: Knex.Transaction,
    chequeId: string,
    from: string | null,
    to: string,
    event: string,
    note: string | null,
    entryId: string | null,
    actor: string,
  ): Promise<void> {
    await trx('chq_cheque_history')
      .withSchema(APP)
      .insert({
        cheque_id: chequeId,
        from_status: from,
        to_status: to,
        event,
        note: note?.slice(0, 500) ?? null,
        journal_entry_id: entryId,
        actor_user_id: actor,
      });
  }

  private async lockVoucher(
    trx: Knex.Transaction,
    id: string,
  ): Promise<VoucherRow> {
    const result = await trx.raw<{ rows: VoucherRow[] }>(
      `SELECT v.id, v.voucher_number, v.book_branch_id, v.cash_account_id, v.party_id,
              v.amount::text AS amount, je.status AS entry_status
         FROM ${APP}.acc_cash_vouchers v
         JOIN ${APP}.acc_journal_entries je ON je.id = v.journal_entry_id
        WHERE v.id = ? AND v.kind = 'payment' AND v.party_type = 'supplier'
        FOR UPDATE OF v`,
      [id],
    );

    if (!result.rows[0]) {
      throw new NotFoundException({
        code: 'CHQ_PAYMENT_NOT_FOUND',
        message: 'The supplier payment voucher was not found.',
      });
    }

    return result.rows[0];
  }

  private async lock(
    trx: Knex.Transaction,
    id: string,
  ): Promise<IssuedChequeRow> {
    const row = await trx('chq_issued_cheques')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<IssuedChequeRow[]>('*')
      .first();

    if (!row) throw this.notFound();

    return row;
  }

  private async require(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<IssuedChequeRow> {
    const row = await db('chq_issued_cheques')
      .withSchema(APP)
      .where({ id })
      .select<IssuedChequeRow[]>('*')
      .first();

    if (!row) throw this.notFound();

    return row;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'CHQ_CHEQUE_NOT_FOUND',
      message: 'Cheque was not found.',
    });
  }

  private async view(cheque: IssuedChequeRow): Promise<IssuedChequeView> {
    const db = this.support.db();
    const [history, supplier, bank, voucher] = await Promise.all([
      db('chq_cheque_history')
        .withSchema(APP)
        .where({ cheque_id: cheque.id })
        .orderBy('created_at')
        .select<ChequeHistoryRow[]>('*'),
      db('pur_suppliers')
        .withSchema(APP)
        .where({ id: cheque.supplier_id })
        .select<{ name: string }[]>('name')
        .first(),
      db('bnk_bank_accounts')
        .withSchema(APP)
        .where({ id: cheque.bank_account_id })
        .select<{ bank_name: string }[]>('bank_name')
        .first(),
      db.raw<{ rows: { status: string }[] }>(
        `SELECT je.status FROM ${APP}.acc_cash_vouchers v
           JOIN ${APP}.acc_journal_entries je ON je.id = v.journal_entry_id
          WHERE v.id = ?`,
        [cheque.payment_voucher_id],
      ),
    ]);

    return {
      ...cheque,
      supplier_name: supplier?.name ?? null,
      bank_name: bank?.bank_name ?? '',
      history,
      next_step:
        cheque.status === 'cancelled' && voucher.rows[0]?.status === 'posted'
          ? 'void_supplier_payment'
          : null,
    };
  }
}
