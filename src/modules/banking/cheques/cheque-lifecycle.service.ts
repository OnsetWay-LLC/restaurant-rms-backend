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
import { PostingService } from '../../accounting/journal-entries/posting.service';
import { NotificationsService } from '../../notifications/notifications.service';
import type { IssuedChequeRow, IssuedChequeView } from '../banking.types';
import {
  APP,
  BankingSupportService,
  assertDate,
  positive,
} from '../common/bnk-support.service';
import type {
  BounceChequeDto,
  DepositChequeDto,
  ReplaceChequeDto,
} from '../dto/n8-banking.dto';

import { ChequeReopenService } from './cheque-reopen.service';
import type { RepayResult, ReopenCut } from './cheque-reopen.service';
import { ChequesService } from './cheques.service';

const DEPOSIT = 'chq.check.deposit';
const BOUNCE = 'chq.check.bounce';
const REPLACE = 'chq.check.replace';
const BOUNCE_WINDOW_DAYS = 90;

interface LifecycleColumns {
  presented_on: string | null;
  bounced_reason_code: string | null;
  bounced_note: string | null;
  bounced_at: Date | null;
  bounce_entry_id: string | null;
  replaced_by_cheque_id: string | null;
  replaces_cheque_id: string | null;
  replace_note: string | null;
  /* Z2_FIN */
  reopen_mode: 'reopen' | 'park' | null;
  reopen_entry_id: string | null;
  reopen_cuts: ReopenCut[] | null;
  reopened_at: Date | null;
  repay_entry_id: string | null;
}

type LifecycleRow = IssuedChequeRow & LifecycleColumns;

export interface ChequeLifecycleView
  extends IssuedChequeView, LifecycleColumns {
  supplier_bounces_90d: number;
  lifecycle_next_step: 'replace_cheque' | 'void_supplier_payment' | null;
  /* Z2_FIN: the supplier invoices that were opened again by the bounce */
  reopened_invoices: ReopenCut[];
}

export interface ChequeChainItem {
  id: string;
  cheque_no: string;
  status: string;
  amount: string;
  issue_date: string;
  due_date: string;
  replaces_cheque_id: string | null;
  replaced_by_cheque_id: string | null;
}

export interface BounceWarning {
  supplier_id: string;
  window_days: number;
  bounced_count: number;
  warn: boolean;
}

/*
 * N8_MISC / FR-CHQ-004, 007, 009 - the rest of the issued cheque life
 * cycle: pending -> deposited (presented to the bank) -> cleared |
 * bounced, and the replacement of a bounced / cancelled cheque.
 *
 * Accounting decision: a cheque that is dishonoured did not move cash.
 *  - post-dated: the issue entry (Dr bank / Cr cheques payable) stays; the
 *    parked liability is the debt to the supplier.
 *  - dated at issue: the supplier payment credited the bank, so the bounce
 *    parks the amount in cheques payable (Dr bank / Cr cheques payable)
 *    when the bank account has that account; otherwise nothing is posted
 *    and the response says to void the supplier payment from purchasing.
 *  - replace: releases the parked liability (Dr cheques payable / Cr bank)
 *    and issues the new cheque with the normal issue rules.
 */
@Injectable()
export class ChequeLifecycleService {
  constructor(
    private readonly support: BankingSupportService,
    private readonly posting: PostingService,
    private readonly cheques: ChequesService,
    private readonly notifications: NotificationsService,
    private readonly reopener: ChequeReopenService,
  ) {}

  /* ------------------------------ deposit --------------------------- */

  async deposit(
    id: string,
    dto: DepositChequeDto,
    user: AuthenticatedUserContext,
  ): Promise<ChequeLifecycleView> {
    assertDate(dto.presented_on, 'presented_on');

    await this.support.db().transaction(async (trx) => {
      const cheque = await this.lock(trx, id);
      const bank = await this.support.findBank(trx, cheque.bank_account_id);

      await this.support.assertWrite(user, DEPOSIT, bank.branch_id);

      if (cheque.status === 'deposited') return;

      this.assertFrom(cheque, ['pending'], 'deposited');

      if (
        dto.presented_on < cheque.issue_date ||
        dto.presented_on > (await this.support.today(trx))
      ) {
        throw new UnprocessableEntityException({
          code: 'CHQ_PRESENT_DATE_INVALID',
          message: 'presented_on must be between the issue date and today.',
        });
      }

      await trx('chq_issued_cheques')
        .withSchema(APP)
        .where({ id })
        .update({ status: 'deposited', presented_on: dto.presented_on });
      await this.history(
        trx,
        id,
        'pending',
        'deposited',
        'deposited',
        dto.presented_on,
        null,
        user.claims.sub,
      );
      await this.support.event(
        trx,
        'chq_issued_cheque',
        id,
        'cheque.deposited',
        user.claims.sub,
        {
          presented_on: dto.presented_on,
        },
      );
    });

    return this.view(id, user);
  }

  /* ------------------------------ bounce ---------------------------- */

  async bounce(
    id: string,
    dto: BounceChequeDto,
    user: AuthenticatedUserContext,
  ): Promise<ChequeLifecycleView> {
    if (
      dto.reason_code === 'other' &&
      (!dto.note || dto.note.trim().length < 3)
    ) {
      throw new BadRequestException({
        code: 'CHQ_BOUNCE_NOTE_REQUIRED',
        message: 'A note is required when the reason is "other".',
      });
    }

    const db = this.support.db();
    const state: { bounced: LifecycleRow | null; cuts: ReopenCut[] } = {
      bounced: null,
      cuts: [],
    };

    await db.transaction(async (trx) => {
      const cheque = await this.lock(trx, id);
      const bank = await this.support.findBank(trx, cheque.bank_account_id, {
        forUpdate: true,
      });

      await this.support.assertWrite(user, BOUNCE, bank.branch_id);

      if (cheque.status === 'bounced') return;

      this.assertFrom(cheque, ['deposited'], 'bounced');

      const today = await this.support.today(trx);
      let entryId: string | null = null;
      let cuts: ReopenCut[] = [];
      const reopen = dto.reopen_invoices !== false;

      if (reopen) {
        const result = await this.reopener.reopenWithin(
          trx,
          cheque,
          bank,
          today,
          user,
        );

        entryId = result.entryId;
        cuts = result.cuts;
      } else if (!cheque.is_post_dated && bank.cheques_payable_account_id) {
        this.support.assertNotReconciled(bank, today);
        await this.support.assertPeriodOpen(trx, today, [bank.branch_id]);

        const text = `Cheque ${cheque.cheque_no} bounced`;
        const entry = await this.posting.postEntry(
          trx,
          {
            entry_date: today,
            entry_type: 'payment',
            description: text,
            source_module: 'chq',
            source_event_id: `bounce:${cheque.id}`,
            amounts_in: 'branch_currency',
            lines: [
              {
                account_id: bank.gl_account_id,
                branch_id: bank.branch_id,
                debit: new Decimal(cheque.amount).toFixed(4),
                description: text,
              },
              {
                account_id: bank.cheques_payable_account_id,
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

      await trx('chq_issued_cheques')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'bounced',
          bounced_reason_code: dto.reason_code,
          bounced_note: dto.note?.trim() ?? null,
          bounced_at: trx.fn.now(),
          bounced_by: user.claims.sub,
          bounce_entry_id: entryId,
          reopen_mode: reopen ? 'reopen' : 'park',
          reopen_entry_id: reopen ? entryId : null,
          reopen_cuts: reopen ? JSON.stringify(cuts) : null,
          reopened_at: reopen ? trx.fn.now() : null,
        });
      state.cuts = cuts;
      await this.history(
        trx,
        id,
        'deposited',
        'bounced',
        'bounced',
        dto.reason_code,
        entryId,
        user.claims.sub,
      );
      await this.support.event(
        trx,
        'chq_issued_cheque',
        id,
        'cheque.bounced',
        user.claims.sub,
        {
          reason_code: dto.reason_code,
          note: dto.note ?? null,
        },
      );
      state.bounced = cheque;
    });

    const bounced = state.bounced;

    if (bounced) {
      await this.notifications.notifySafe({
        type: 'pos.cheque_bounced',
        params: {
          kind: 'issued_cheque',
          cheque_no: bounced.cheque_no,
          amount: new Decimal(bounced.amount).toFixed(3),
          reason_code: dto.reason_code,
          reopened_invoices: state.cuts.map((cut) => cut.invoice_number),
        },
        entity: {
          kind: 'chq_issued_cheque',
          id: bounced.id,
          label: String(bounced.cheque_no),
        },
        actorUserId: user.claims.sub,
        recipients: {
          permissions: [{ code: 'chq.alert.view', branchId: null }],
        },
        dedupeKey: `chq_bounced:${bounced.id}`,
      });
    }

    return this.view(id, user);
  }

  /* ------------------------------ replace --------------------------- */

  async replace(
    id: string,
    dto: ReplaceChequeDto,
    key: string,
    user: AuthenticatedUserContext,
  ): Promise<ChequeLifecycleView> {
    assertDate(dto.issue_date, 'issue_date');
    assertDate(dto.due_date, 'due_date');

    const db = this.support.db();
    const newId = await db.transaction(async (trx) => {
      const old = await this.lock(trx, id);
      const bank = await this.support.findBank(trx, old.bank_account_id, {
        forUpdate: true,
      });

      await this.support.assertWrite(user, REPLACE, bank.branch_id);

      /* a retry with the same key returns the replacement already made */
      if (old.replaced_by_cheque_id) {
        const replacement = await trx('chq_issued_cheques')
          .withSchema(APP)
          .where({ id: old.replaced_by_cheque_id })
          .select<{ id: string; idempotency_key: string }[]>(
            'id',
            'idempotency_key',
          )
          .first();

        if (replacement && replacement.idempotency_key === key)
          return replacement.id;

        throw new ConflictException({
          code: 'CHQ_ALREADY_REPLACED',
          message: 'This cheque was already replaced.',
          replaced_by_cheque_id: old.replaced_by_cheque_id,
        });
      }

      if (old.status !== 'bounced' && old.status !== 'cancelled') {
        throw new ConflictException({
          code: 'CHQ_REPLACE_NOT_ALLOWED',
          message: 'Only a bounced or cancelled cheque can be replaced.',
          status: old.status,
        });
      }

      const amount = dto.amount
        ? positive(dto.amount, 'CHQ_AMOUNT_INVALID')
        : new Decimal(old.amount);

      if (!amount.eq(old.amount) && (!dto.note || dto.note.trim().length < 3)) {
        throw new BadRequestException({
          code: 'CHQ_REPLACE_NOTE_REQUIRED',
          message:
            'A note is required when the replacement amount differs from the original.',
        });
      }

      /*
       * reopen mode: the supplier was restored at the bounce, so the replacement pays
       * again (Dr supplier / Cr bank) and takes back the invoices that are still open.
       * park mode: release the liability parked for the old cheque (see class comment).
       */
      let releaseEntryId: string | null = null;
      let repay: RepayResult | null = null;

      if (old.status === 'bounced' && old.reopen_mode === 'reopen') {
        repay = await this.reopener.repayWithin(
          trx,
          old,
          old.reopen_cuts ?? [],
          bank,
          amount,
          dto.issue_date,
          user,
        );
        releaseEntryId = repay.entryId;
      } else {
        const parked =
          old.status === 'bounced' &&
          (old.bounce_entry_id !== null || old.is_post_dated);

        if (parked && bank.cheques_payable_account_id) {
          this.support.assertNotReconciled(bank, dto.issue_date);
          await this.support.assertPeriodOpen(trx, dto.issue_date, [
            bank.branch_id,
          ]);

          const text = `Cheque ${old.cheque_no} replaced`;
          const entry = await this.posting.postEntry(
            trx,
            {
              entry_date: dto.issue_date,
              entry_type: 'payment',
              description: text,
              source_module: 'chq',
              source_event_id: `replace-release:${old.id}`,
              amounts_in: 'branch_currency',
              lines: [
                {
                  account_id: bank.cheques_payable_account_id,
                  branch_id: bank.branch_id,
                  debit: new Decimal(old.amount).toFixed(4),
                  description: text,
                },
                {
                  account_id: bank.gl_account_id,
                  branch_id: bank.branch_id,
                  credit: new Decimal(old.amount).toFixed(4),
                  description: text,
                },
              ],
            },
            user.claims.sub,
          );

          releaseEntryId = entry.id;
        }
      }

      const createdId = await this.cheques.issueWithin(
        trx,
        {
          cheque_book_id: dto.cheque_book_id,
          payment_voucher_id: old.payment_voucher_id,
          amount: amount.toFixed(4),
          issue_date: dto.issue_date,
          due_date: dto.due_date,
          invoice_id: old.invoice_id ?? undefined,
        },
        amount,
        key,
        user,
      );

      await trx('chq_issued_cheques')
        .withSchema(APP)
        .where({ id: createdId })
        .update({
          replaces_cheque_id: old.id,
          replace_note: dto.note?.trim() ?? null,
        });
      await trx('chq_issued_cheques')
        .withSchema(APP)
        .where({ id: old.id })
        .update({
          replaced_by_cheque_id: createdId,
          repay_entry_id: repay ? repay.entryId : null,
        });
      await this.history(
        trx,
        old.id,
        old.status,
        old.status,
        'replaced',
        `replaced by ${createdId}`,
        releaseEntryId,
        user.claims.sub,
      );
      await this.history(
        trx,
        createdId,
        'pending',
        'pending',
        'replaces',
        `replaces ${old.id}`,
        null,
        user.claims.sub,
      );
      await this.support.event(
        trx,
        'chq_issued_cheque',
        old.id,
        'cheque.replaced',
        user.claims.sub,
        {
          new_cheque_id: createdId,
          amount: amount.toFixed(4),
          reallocated: repay
            ? repay.reallocated.map(
                (item) => `${item.invoice_number}:${item.amount}`,
              )
            : [],
        },
      );

      return createdId;
    });

    return this.view(newId, user);
  }

  /* ------------------------------- reads ---------------------------- */

  /* the whole replacement chain this cheque belongs to, oldest first */
  async chain(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<ChequeChainItem[]> {
    const db = this.support.db();
    const start = await this.require(db, id);
    const bank = await this.support.findBank(db, start.bank_account_id);

    await this.support.assertRead(user, 'chq.check.view', bank.branch_id);

    let head = start;
    const seen = new Set<string>([head.id]);

    while (head.replaces_cheque_id && !seen.has(head.replaces_cheque_id)) {
      head = await this.require(db, head.replaces_cheque_id);
      seen.add(head.id);
    }

    const items: ChequeChainItem[] = [];
    let current: LifecycleRow | null = head;
    const walked = new Set<string>();

    while (current && !walked.has(current.id)) {
      walked.add(current.id);
      items.push({
        id: current.id,
        cheque_no: String(current.cheque_no),
        status: current.status,
        amount: current.amount,
        issue_date: String(current.issue_date).slice(0, 10),
        due_date: String(current.due_date).slice(0, 10),
        replaces_cheque_id: current.replaces_cheque_id,
        replaced_by_cheque_id: current.replaced_by_cheque_id,
      });
      current = current.replaced_by_cheque_id
        ? await this.require(db, current.replaced_by_cheque_id)
        : null;
    }

    return items;
  }

  async bounceWarning(supplierId: string): Promise<BounceWarning> {
    const count = await this.bounceCount(this.support.db(), supplierId);

    return {
      supplier_id: supplierId,
      window_days: BOUNCE_WINDOW_DAYS,
      bounced_count: count,
      warn: count >= 3,
    };
  }

  /* ----------------------------- helpers ---------------------------- */

  private async bounceCount(
    db: Knex | Knex.Transaction,
    supplierId: string,
  ): Promise<number> {
    const result = await db.raw<{ rows: { n: string }[] }>(
      `SELECT count(*)::text AS n FROM ${APP}.chq_issued_cheques
        WHERE supplier_id = ? AND status = 'bounced'
          AND bounced_at >= now() - (? * interval '1 day')`,
      [supplierId, BOUNCE_WINDOW_DAYS],
    );

    return Number(result.rows[0]?.n ?? 0);
  }

  private async view(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<ChequeLifecycleView> {
    const base = await this.cheques.get(id, user);
    const extra = await this.require(this.support.db(), id);
    const bounces = await this.bounceCount(this.support.db(), base.supplier_id);

    return {
      ...base,
      presented_on: extra.presented_on,
      bounced_reason_code: extra.bounced_reason_code,
      bounced_note: extra.bounced_note,
      bounced_at: extra.bounced_at,
      bounce_entry_id: extra.bounce_entry_id,
      replaced_by_cheque_id: extra.replaced_by_cheque_id,
      replaces_cheque_id: extra.replaces_cheque_id,
      replace_note: extra.replace_note,
      reopen_mode: extra.reopen_mode,
      reopen_entry_id: extra.reopen_entry_id,
      reopen_cuts: extra.reopen_cuts,
      reopened_at: extra.reopened_at,
      repay_entry_id: extra.repay_entry_id,
      reopened_invoices: extra.reopen_cuts ?? [],
      supplier_bounces_90d: bounces,
      lifecycle_next_step:
        extra.status === 'bounced' && !extra.replaced_by_cheque_id
          ? extra.reopen_mode === 'reopen' ||
            extra.bounce_entry_id ||
            extra.is_post_dated
            ? 'replace_cheque'
            : 'void_supplier_payment'
          : null,
    };
  }

  /* BR-CHQ-04: the state machine is enforced here */
  private assertFrom(
    cheque: LifecycleRow,
    allowed: string[],
    target: string,
  ): void {
    if (cheque.status === 'cleared') {
      throw new ConflictException({
        code: 'CHQ_ALREADY_CLEARED',
        message: 'The cheque is already cleared.',
      });
    }

    if (!allowed.includes(cheque.status)) {
      throw new ConflictException({
        code: 'CHQ_INVALID_TRANSITION',
        message: `A ${cheque.status} cheque cannot move to ${target}.`,
        status: cheque.status,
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

  private async lock(trx: Knex.Transaction, id: string): Promise<LifecycleRow> {
    const row = await trx('chq_issued_cheques')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<LifecycleRow[]>('*')
      .first();

    if (!row) throw this.notFound();

    return row;
  }

  private async require(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<LifecycleRow> {
    const row = await db('chq_issued_cheques')
      .withSchema(APP)
      .where({ id })
      .select<LifecycleRow[]>('*')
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
}
