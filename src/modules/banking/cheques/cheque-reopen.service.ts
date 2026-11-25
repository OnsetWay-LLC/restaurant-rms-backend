import {
  ConflictException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import type { BankAccountRow, IssuedChequeRow } from '../banking.types';
import { APP, BankingSupportService } from '../common/bnk-support.service';

/* one slice of a supplier payment taken back because the cheque bounced */
export interface ReopenCut {
  allocation_id: string;
  invoice_id: string;
  invoice_number: string;
  amount: string;
}

export interface ReopenResult {
  entryId: string | null;
  cuts: ReopenCut[];
}

export interface RepayResult {
  entryId: string;
  reallocated: ReopenCut[];
}

interface VoucherLite {
  id: string;
  voucher_number: string;
  book_branch_id: string;
  journal_entry_id: string;
  entry_status: string;
}

interface AllocationLite {
  id: string;
  invoice_id: string;
  invoice_number: string;
  amount: string;
  settlement_rate: string | null;
}

interface InvoiceLite {
  total: string;
  paid_amount: string;
  credited_amount: string | null;
}

/*
 * Z2_FIN - a dishonoured cheque did not pay the supplier, so the invoices it
 * paid are opened again (BR-CHQ bounce) and the books say the same:
 *
 *   dated at issue : the payment voucher did Dr supplier / Cr bank. The bounce
 *                    posts Dr bank / Cr supplier (the money never left).
 *   post-dated     : voucher Dr supplier / Cr bank, issue Dr bank / Cr cheques
 *                    payable. The bounce posts Dr cheques payable / Cr supplier
 *                    (the parked liability goes back to the supplier).
 *   voucher voided : the supplier is already restored; only a post-dated
 *                    cheque still has the parked liability, released with
 *                    Dr cheques payable / Cr bank.
 *
 * Allocation rows of the voucher are cut by the cheque amount (newest first, or
 * only the invoice the cheque was issued for); the cut rows stay as history
 * (voided_at + bounce_cheque_id) and keep the money "dead" on the voucher
 * (bounce_open) so the remainder cannot be allocated again by mistake.
 * A replacement cheque re-applies the payment (Dr supplier / Cr bank) and
 * re-allocates what is still open. A foreign-currency payment (settlement
 * rate on the allocation) cannot be cut: void the payment from purchasing, or
 * bounce with reopen_invoices=false.
 */
@Injectable()
export class ChequeReopenService {
  constructor(
    private readonly support: BankingSupportService,
    private readonly posting: PostingService,
  ) {}

  async reopenWithin(
    trx: Knex.Transaction,
    cheque: IssuedChequeRow,
    bank: BankAccountRow,
    today: string,
    user: AuthenticatedUserContext,
  ): Promise<ReopenResult> {
    const voucher = await this.lockVoucher(trx, cheque.payment_voucher_id);
    const amount = new Decimal(cheque.amount);
    const text = `Cheque ${cheque.cheque_no} bounced - ${voucher.voucher_number}`;

    if (voucher.entry_status === 'reversed') {
      /* the supplier debt is already restored; only the parked liability is left */
      if (!cheque.issue_entry_id || !bank.cheques_payable_account_id)
        return { entryId: null, cuts: [] };

      const issue = await trx('acc_journal_entries')
        .withSchema(APP)
        .where({ id: cheque.issue_entry_id })
        .select<{ status: string }[]>('status')
        .first();

      if (!issue || issue.status === 'reversed')
        return { entryId: null, cuts: [] };

      this.support.assertNotReconciled(bank, today);
      await this.support.assertPeriodOpen(trx, today, [bank.branch_id]);

      const release = await this.posting.postEntry(
        trx,
        {
          entry_date: today,
          entry_type: 'payment',
          description: text,
          source_module: 'chq',
          source_event_id: `bounce-release:${cheque.id}`,
          amounts_in: 'branch_currency',
          lines: [
            {
              account_id: bank.cheques_payable_account_id,
              branch_id: bank.branch_id,
              debit: amount.toFixed(4),
              description: text,
            },
            {
              account_id: bank.gl_account_id,
              branch_id: bank.branch_id,
              credit: amount.toFixed(4),
              description: text,
            },
          ],
        },
        user.claims.sub,
      );

      return { entryId: release.id, cuts: [] };
    }

    if (cheque.is_post_dated && !bank.cheques_payable_account_id) {
      throw new UnprocessableEntityException({
        code: 'CHQ_PAYABLE_ACCOUNT_REQUIRED',
        message: 'Set the cheques payable account on the bank account first.',
      });
    }

    const supplierAccount = await this.supplierAccountOf(
      trx,
      voucher.journal_entry_id,
    );
    const cuts = await this.cutAllocations(
      trx,
      cheque,
      voucher,
      amount,
      text,
      user,
    );
    const debitAccount = cheque.is_post_dated
      ? (bank.cheques_payable_account_id as string)
      : bank.gl_account_id;

    if (!cheque.is_post_dated) this.support.assertNotReconciled(bank, today);

    await this.support.assertPeriodOpen(trx, today, [bank.branch_id]);

    const entry = await this.posting.postEntry(
      trx,
      {
        entry_date: today,
        entry_type: 'payment',
        description: text,
        source_module: 'chq',
        source_event_id: `bounce-reopen:${cheque.id}`,
        amounts_in: 'branch_currency',
        lines: [
          {
            account_id: debitAccount,
            branch_id: bank.branch_id,
            debit: amount.toFixed(4),
            description: text,
          },
          {
            account_id: supplierAccount,
            branch_id: voucher.book_branch_id,
            credit: amount.toFixed(4),
            description: text,
          },
        ],
      },
      user.claims.sub,
    );

    return { entryId: entry.id, cuts };
  }

  /*
   * The replacement cheque pays the supplier again: Dr supplier / Cr bank for
   * the new amount, and the invoices that are still open take the money back.
   */
  async repayWithin(
    trx: Knex.Transaction,
    old: IssuedChequeRow,
    cuts: ReopenCut[],
    bank: BankAccountRow,
    newAmount: Decimal,
    date: string,
    user: AuthenticatedUserContext,
  ): Promise<RepayResult> {
    const voucher = await this.lockVoucher(trx, old.payment_voucher_id);

    if (voucher.entry_status === 'reversed') {
      throw new ConflictException({
        code: 'CHQ_VOUCHER_VOIDED',
        message:
          'The supplier payment is voided; make a new supplier payment instead of replacing the cheque.',
      });
    }

    const supplierAccount = await this.supplierAccountOf(
      trx,
      voucher.journal_entry_id,
    );

    this.support.assertNotReconciled(bank, date);
    await this.support.assertPeriodOpen(trx, date, [bank.branch_id]);

    const text = `Cheque ${old.cheque_no} replaced - ${voucher.voucher_number}`;
    const entry = await this.posting.postEntry(
      trx,
      {
        entry_date: date,
        entry_type: 'payment',
        description: text,
        source_module: 'chq',
        source_event_id: `repay:${old.id}`,
        amounts_in: 'branch_currency',
        lines: [
          {
            account_id: supplierAccount,
            branch_id: voucher.book_branch_id,
            debit: newAmount.toFixed(4),
            description: text,
          },
          {
            account_id: bank.gl_account_id,
            branch_id: bank.branch_id,
            credit: newAmount.toFixed(4),
            description: text,
          },
        ],
      },
      user.claims.sub,
    );
    const reallocated: ReopenCut[] = [];
    let remaining = newAmount;

    for (const cut of cuts) {
      if (remaining.lte(0)) break;

      const invoice = await trx('pur_invoices')
        .withSchema(APP)
        .where({ id: cut.invoice_id })
        .forUpdate()
        .select<InvoiceLite[]>('total', 'paid_amount', 'credited_amount')
        .first();

      if (!invoice) continue;

      const open = new Decimal(invoice.total)
        .minus(invoice.paid_amount)
        .minus(invoice.credited_amount ?? 0);
      const take = Decimal.min(new Decimal(cut.amount), remaining, open);

      if (take.lte(0)) continue;

      const inserted = await trx('pur_invoice_payments')
        .withSchema(APP)
        .insert({
          invoice_id: cut.invoice_id,
          cash_voucher_id: voucher.id,
          amount: take.toFixed(4),
          created_by: user.claims.sub,
        })
        .returning<{ id: string }[]>('id');

      await trx('pur_invoices')
        .withSchema(APP)
        .where({ id: cut.invoice_id })
        .update({
          paid_amount: new Decimal(invoice.paid_amount).plus(take).toFixed(4),
        });
      await this.invoiceEvent(
        trx,
        cut.invoice_id,
        'payment_allocated',
        `${voucher.voucher_number}: ${take.toFixed(4)} (replacement of cheque ${old.cheque_no})`,
        user,
      );
      reallocated.push({
        allocation_id: inserted[0].id,
        invoice_id: cut.invoice_id,
        invoice_number: cut.invoice_number,
        amount: take.toFixed(4),
      });
      remaining = remaining.minus(take);
    }

    await trx('pur_invoice_payments')
      .withSchema(APP)
      .where({ bounce_cheque_id: old.id, bounce_open: true })
      .update({ bounce_open: false });

    return { entryId: entry.id, reallocated };
  }

  /* ----------------------------- helpers ---------------------------- */

  private async cutAllocations(
    trx: Knex.Transaction,
    cheque: IssuedChequeRow,
    voucher: VoucherLite,
    amount: Decimal,
    text: string,
    user: AuthenticatedUserContext,
  ): Promise<ReopenCut[]> {
    const bindings: Knex.RawBinding[] = [voucher.id];
    let filter = '';

    if (cheque.invoice_id) {
      filter = 'AND p.invoice_id = ?';
      bindings.push(cheque.invoice_id);
    }

    const rows = await trx.raw<{ rows: AllocationLite[] }>(
      `SELECT p.id, p.invoice_id, i.invoice_number, p.amount::text AS amount,
              p.settlement_rate::text AS settlement_rate
         FROM ${APP}.pur_invoice_payments p
         JOIN ${APP}.pur_invoices i ON i.id = p.invoice_id
        WHERE p.cash_voucher_id = ? AND p.voided_at IS NULL ${filter}
        ORDER BY p.created_at DESC, p.id
          FOR UPDATE OF p`,
      bindings,
    );
    const cuts: ReopenCut[] = [];
    let remaining = amount;

    for (const row of rows.rows) {
      if (remaining.lte(0)) break;

      if (row.settlement_rate !== null) {
        throw new UnprocessableEntityException({
          code: 'CHQ_BOUNCE_FX_PAYMENT',
          message:
            'This payment settles a foreign-currency invoice and cannot be partly cut. Void the supplier payment from purchasing, or bounce with reopen_invoices=false.',
          invoice_id: row.invoice_id,
        });
      }

      const cut = Decimal.min(new Decimal(row.amount), remaining);
      const invoice = await trx('pur_invoices')
        .withSchema(APP)
        .where({ id: row.invoice_id })
        .forUpdate()
        .select<InvoiceLite[]>('total', 'paid_amount', 'credited_amount')
        .first();

      if (cut.eq(row.amount)) {
        await trx('pur_invoice_payments')
          .withSchema(APP)
          .where({ id: row.id })
          .update({
            voided_at: trx.fn.now(),
            void_reason: text.slice(0, 300),
            bounce_cheque_id: cheque.id,
            bounce_open: true,
          });
      } else {
        await trx('pur_invoice_payments')
          .withSchema(APP)
          .where({ id: row.id })
          .update({ amount: new Decimal(row.amount).minus(cut).toFixed(4) });
        await trx('pur_invoice_payments')
          .withSchema(APP)
          .insert({
            invoice_id: row.invoice_id,
            cash_voucher_id: voucher.id,
            amount: cut.toFixed(4),
            created_by: user.claims.sub,
            voided_at: trx.fn.now(),
            void_reason: text.slice(0, 300),
            bounce_cheque_id: cheque.id,
            bounce_open: true,
          });
      }

      await trx('pur_invoices')
        .withSchema(APP)
        .where({ id: row.invoice_id })
        .update({
          paid_amount: Decimal.max(
            0,
            new Decimal(invoice?.paid_amount ?? 0).minus(cut),
          ).toFixed(4),
        });
      await this.invoiceEvent(
        trx,
        row.invoice_id,
        'payment_bounced',
        `${cut.toFixed(4)} - ${text}`,
        user,
      );
      cuts.push({
        allocation_id: row.id,
        invoice_id: row.invoice_id,
        invoice_number: row.invoice_number,
        amount: cut.toFixed(4),
      });
      remaining = remaining.minus(cut);
    }

    return cuts;
  }

  private async invoiceEvent(
    trx: Knex.Transaction,
    invoiceId: string,
    event: string,
    note: string,
    user: AuthenticatedUserContext,
  ): Promise<void> {
    await trx('pur_document_events')
      .withSchema(APP)
      .insert({
        document_type: 'invoice',
        document_id: invoiceId,
        event,
        note: note.slice(0, 500),
        actor_user_id: user.claims.sub,
      });
  }

  /* the account the payment voucher debited = the supplier's payable account */
  private async supplierAccountOf(
    trx: Knex.Transaction,
    entryId: string,
  ): Promise<string> {
    const line = await trx('acc_journal_lines')
      .withSchema(APP)
      .where({ entry_id: entryId })
      .where('debit', '>', 0)
      .orderBy('line_no')
      .select<{ account_id: string }[]>('account_id')
      .first();

    if (!line) {
      throw new UnprocessableEntityException({
        code: 'CHQ_VOUCHER_ENTRY_INVALID',
        message: 'The supplier payment entry has no debit line.',
      });
    }

    return line.account_id;
  }

  private async lockVoucher(
    trx: Knex.Transaction,
    id: string,
  ): Promise<VoucherLite> {
    const result = await trx.raw<{ rows: VoucherLite[] }>(
      `SELECT v.id, v.voucher_number, v.book_branch_id, v.journal_entry_id, je.status AS entry_status
         FROM ${APP}.acc_cash_vouchers v
         JOIN ${APP}.acc_journal_entries je ON je.id = v.journal_entry_id
        WHERE v.id = ?
          FOR UPDATE OF v`,
      [id],
    );
    const row = result.rows[0];

    if (!row) {
      throw new UnprocessableEntityException({
        code: 'CHQ_VOUCHER_NOT_FOUND',
        message: 'The supplier payment voucher was not found.',
      });
    }

    return row;
  }
}
