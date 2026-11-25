import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { PostingService } from '../../accounting/journal-entries/posting.service';
import type {
  BankAccountRow,
  Paginated,
  StatementLineRow,
  UnmatchedItemRow,
} from '../banking.types';
import {
  APP,
  BankingSupportService,
  isUniqueViolation,
} from '../common/bnk-support.service';
import type {
  ClassifyUnmatchedDto,
  ListUnmatchedQueryDto,
  UnmatchedItemType,
} from '../dto/banking.dto';

const VIEW = 'bnk.unmatched_item.view';
const UPDATE = 'bnk.unmatched_item.update';
const APPROVE = 'bnk.unmatched_item.approve';

export interface UnmatchedWorkRow {
  statement_line_id: string;
  bank_account_id: string;
  txn_date: string;
  description: string | null;
  reference: string | null;
  amount: string;
  match_status: string;
  item_id: string | null;
  item_type: UnmatchedItemType | null;
  resolution_status: 'pending' | 'posting_requested' | 'resolved';
  counter_account_id: string | null;
  journal_entry_id: string | null;
  age_days: number;
}

/*
 * FR-BNK-007 - statement lines nothing matched: classify them, and post
 * bank fees / interest as a journal entry. BR-BNK-13: bank fees and
 * interest are outside the tax scope - the entry never has a tax line.
 */
@Injectable()
export class UnmatchedService {
  constructor(
    private readonly support: BankingSupportService,
    private readonly posting: PostingService,
  ) {}

  /* ------------------------------ list ------------------------------ */

  async list(
    query: ListUnmatchedQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<Paginated<UnmatchedWorkRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const readable = await this.support.readableBooks(user, VIEW);
    const base = this.support
      .db()('bnk_statement_lines as s')
      .withSchema(APP)
      .join('bnk_statement_imports as i', 'i.id', 's.import_id')
      .join('bnk_bank_accounts as b', 'b.id', 's.bank_account_id')
      .leftJoin('bnk_unmatched_items as u', 'u.statement_line_id', 's.id')
      .whereNull('i.voided_at')
      .whereIn('b.branch_id', readable)
      .where((builder) => {
        void builder
          .whereNot('s.match_status', 'matched')
          .orWhere('u.resolution_status', 'resolved');
      });

    if (query.bank_account_id)
      base.andWhere('s.bank_account_id', query.bank_account_id);
    if (query.item_type) base.andWhere('u.item_type', query.item_type);
    if (query.resolution_status) {
      if (query.resolution_status === 'pending') {
        base.andWhere((builder) => {
          void builder
            .whereNull('u.id')
            .orWhere('u.resolution_status', 'pending');
        });
      } else {
        base.andWhere('u.resolution_status', query.resolution_status);
      }
    }

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('s.id as count');
    const items = await base
      .clone()
      .select<UnmatchedWorkRow[]>(
        's.id as statement_line_id',
        's.bank_account_id',
        this.support.db().raw('s.txn_date::text as txn_date'),
        's.description',
        's.reference',
        this.support.db().raw('s.amount::text as amount'),
        's.match_status',
        'u.id as item_id',
        'u.item_type',
        this.support
          .db()
          .raw("COALESCE(u.resolution_status, 'pending') as resolution_status"),
        'u.counter_account_id',
        'u.journal_entry_id',
        this.support.db().raw('(CURRENT_DATE - s.txn_date)::int as age_days'),
      )
      .orderBy('s.txn_date')
      .orderBy('s.line_no')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  /* ---------------------------- classify ---------------------------- */

  async classify(
    dto: ClassifyUnmatchedDto,
    itemId: string | null,
    user: AuthenticatedUserContext,
  ): Promise<UnmatchedItemRow> {
    const db = this.support.db();
    const id = await db.transaction(async (trx) => {
      let item: UnmatchedItemRow | undefined;

      if (itemId) {
        item = await this.lock(trx, itemId);
      }

      const lineId = item?.statement_line_id ?? dto.statement_line_id;

      if (!lineId) {
        throw new UnprocessableEntityException({
          code: 'BNK_STATEMENT_LINE_REQUIRED',
          message: 'statement_line_id is required.',
        });
      }

      const line = await this.requireLine(trx, lineId);
      const bank = await this.support.findBank(trx, line.bank_account_id);

      await this.support.assertWrite(user, UPDATE, bank.branch_id);

      if (!item) {
        item = await trx('bnk_unmatched_items')
          .withSchema(APP)
          .where({ statement_line_id: line.id })
          .forUpdate()
          .select<UnmatchedItemRow[]>('*')
          .first();
      }

      if (item && item.resolution_status !== 'pending') {
        throw new ConflictException({
          code: 'BNK_ITEM_LOCKED',
          message: `The item is ${item.resolution_status} and can no longer be changed.`,
        });
      }

      if (!item && line.match_status !== 'unmatched') {
        throw new ConflictException({
          code: 'BNK_LINE_NOT_UNMATCHED',
          message:
            'Only unmatched statement lines can be classified (unmatch the suggestion first).',
        });
      }

      const type = dto.item_type ?? item?.item_type;

      if (!type) {
        throw new UnprocessableEntityException({
          code: 'BNK_ITEM_TYPE_REQUIRED',
          message: 'item_type is required.',
        });
      }

      this.assertSign(type, line.amount);

      if (dto.counter_account_id) {
        await this.support.requireAccount(trx, dto.counter_account_id, {
          types:
            type === 'interest'
              ? ['revenue']
              : type === 'bank_fee'
                ? ['expense']
                : undefined,
          bookId: bank.branch_id,
          label: 'The counter account',
        });
      }

      if (item) {
        await trx('bnk_unmatched_items')
          .withSchema(APP)
          .where({ id: item.id })
          .update({
            item_type: type,
            counter_account_id:
              dto.counter_account_id ?? item.counter_account_id,
            notes: dto.notes ?? item.notes,
            classified_by: user.claims.sub,
            classified_at: trx.fn.now(),
          });
        await this.support.event(
          trx,
          'bnk_unmatched_item',
          item.id,
          'unmatched.classified',
          user.claims.sub,
          { item_type: type },
        );

        return item.id;
      }

      const [created] = await trx('bnk_unmatched_items')
        .withSchema(APP)
        .insert({
          statement_line_id: line.id,
          bank_account_id: bank.id,
          item_type: type,
          counter_account_id: dto.counter_account_id ?? null,
          notes: dto.notes ?? null,
          classified_by: user.claims.sub,
        })
        .returning<{ id: string }[]>('id');

      await this.support.event(
        trx,
        'bnk_unmatched_item',
        created.id,
        'unmatched.classified',
        user.claims.sub,
        { item_type: type },
      );

      return created.id;
    });

    return this.require(db, id);
  }

  /* ---------------------------- post request ------------------------ */

  async requestPosting(
    id: string,
    idempotencyKey: string,
    user: AuthenticatedUserContext,
  ): Promise<UnmatchedItemRow> {
    const db = this.support.db();

    try {
      await db.transaction(async (trx) => {
        const item = await this.lock(trx, id);
        const bank = await this.support.findBank(trx, item.bank_account_id);

        await this.support.assertWrite(user, UPDATE, bank.branch_id);

        if (item.resolution_status !== 'pending') {
          if (item.post_idempotency_key === idempotencyKey) return;

          throw new ConflictException({
            code: 'BNK_ITEM_ALREADY_REQUESTED',
            message: `The item is already ${item.resolution_status}.`,
            journal_entry_id: item.journal_entry_id,
          });
        }

        if (item.item_type !== 'bank_fee' && item.item_type !== 'interest') {
          throw new UnprocessableEntityException({
            code: 'BNK_ITEM_NOT_POSTABLE',
            message:
              'Only bank fees and interest are posted as a journal entry.',
            item_type: item.item_type,
          });
        }

        this.counterAccountOf(item, bank);

        await trx('bnk_unmatched_items').withSchema(APP).where({ id }).update({
          resolution_status: 'posting_requested',
          post_idempotency_key: idempotencyKey,
          post_requested_by: user.claims.sub,
          post_requested_at: trx.fn.now(),
        });
        await this.support.event(
          trx,
          'bnk_unmatched_item',
          id,
          'unmatched.post_requested',
          user.claims.sub,
        );
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'This Idempotency-Key was used for a different item.',
        });
      }

      throw error;
    }

    return this.require(db, id);
  }

  /* ------------------------------ approve --------------------------- */

  async approve(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<UnmatchedItemRow> {
    const db = this.support.db();

    await db.transaction(async (trx) => {
      const item = await this.lock(trx, id);
      const line = await this.requireLine(trx, item.statement_line_id);
      const bank = await this.support.findBank(trx, item.bank_account_id, {
        forUpdate: true,
      });

      await this.support.assertWrite(user, APPROVE, bank.branch_id);

      if (item.resolution_status === 'resolved') return;

      if (item.resolution_status !== 'posting_requested') {
        throw new ConflictException({
          code: 'BNK_POSTING_NOT_REQUESTED',
          message: 'Request the posting first.',
        });
      }

      this.assertSign(item.item_type, line.amount);
      this.support.assertBankActive(bank);
      this.support.assertNotReconciled(bank, line.txn_date);
      await this.support.assertPeriodOpen(trx, line.txn_date, [bank.branch_id]);

      const counterId = this.counterAccountOf(item, bank);

      await this.support.requireAccount(trx, counterId, {
        bookId: bank.branch_id,
        label: 'The counter account',
      });

      const amount = new Decimal(line.amount).abs().toFixed(4);
      const isFee = new Decimal(line.amount).isNegative();
      const text =
        `${isFee ? 'Bank fee' : 'Bank interest'} - ${line.description ?? line.reference ?? line.txn_date}`.slice(
          0,
          480,
        );
      const entry = await this.posting.postEntry(
        trx,
        {
          entry_date: line.txn_date,
          entry_type: isFee ? 'payment' : 'receipt',
          description: text,
          source_module: 'bnk',
          source_event_id: `unmatched:${item.id}`,
          amounts_in: 'branch_currency',
          lines: [
            isFee
              ? {
                  account_id: counterId,
                  branch_id: bank.branch_id,
                  debit: amount,
                  description: text,
                }
              : {
                  account_id: bank.gl_account_id,
                  branch_id: bank.branch_id,
                  debit: amount,
                  description: text,
                },
            isFee
              ? {
                  account_id: bank.gl_account_id,
                  branch_id: bank.branch_id,
                  credit: amount,
                  description: text,
                }
              : {
                  account_id: counterId,
                  branch_id: bank.branch_id,
                  credit: amount,
                  description: text,
                },
          ],
        },
        user.claims.sub,
      );
      const bankLine = await trx('acc_journal_lines')
        .withSchema(APP)
        .where({ entry_id: entry.id, account_id: bank.gl_account_id })
        .select<{ id: string }[]>('id')
        .first();

      if (!bankLine) {
        throw new UnprocessableEntityException({
          code: 'BNK_POSTING_FAILED',
          message: 'The journal entry has no line on the bank account.',
        });
      }

      await trx('bnk_reconciliation_matches').withSchema(APP).insert({
        statement_line_id: line.id,
        journal_line_id: bankLine.id,
        match_method: 'adjustment',
        confidence_score: 100,
        status: 'confirmed',
        created_by: user.claims.sub,
        confirmed_by: user.claims.sub,
        confirmed_at: trx.fn.now(),
      });
      await trx('bnk_statement_lines')
        .withSchema(APP)
        .where({ id: line.id })
        .update({ match_status: 'matched' });
      await trx('bnk_unmatched_items').withSchema(APP).where({ id }).update({
        resolution_status: 'resolved',
        journal_entry_id: entry.id,
        resolved_by: user.claims.sub,
        resolved_at: trx.fn.now(),
      });
      await this.support.event(
        trx,
        'bnk_unmatched_item',
        id,
        'unmatched.approved',
        user.claims.sub,
        {
          journal_entry_id: entry.id,
        },
      );
    });

    return this.require(db, id);
  }

  async get(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<UnmatchedItemRow> {
    const item = await this.require(this.support.db(), id);
    const bank = await this.support.findBank(
      this.support.db(),
      item.bank_account_id,
    );

    await this.support.assertRead(user, VIEW, bank.branch_id);

    return item;
  }

  /* ----------------------------- helpers ---------------------------- */

  private assertSign(type: UnmatchedItemType, amount: string): void {
    const value = new Decimal(amount);

    if (type === 'bank_fee' && !value.isNegative()) {
      throw new UnprocessableEntityException({
        code: 'BNK_ITEM_SIGN_MISMATCH',
        message: 'A bank fee is a money-out line (negative amount).',
      });
    }

    if (
      (type === 'interest' || type === 'unidentified_deposit') &&
      !value.gt(0)
    ) {
      throw new UnprocessableEntityException({
        code: 'BNK_ITEM_SIGN_MISMATCH',
        message:
          'Interest and unidentified deposits are money-in lines (positive amount).',
      });
    }
  }

  private counterAccountOf(
    item: UnmatchedItemRow,
    bank: BankAccountRow,
  ): string {
    const id =
      item.counter_account_id ??
      (item.item_type === 'interest'
        ? bank.interest_account_id
        : bank.fee_account_id);

    if (!id) {
      throw new UnprocessableEntityException({
        code: 'BNK_COUNTER_ACCOUNT_REQUIRED',
        message:
          'Choose the expense / income account (counter_account_id) or set the default fee / interest account on the bank account.',
      });
    }

    return id;
  }

  private async require(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<UnmatchedItemRow> {
    const row = await db('bnk_unmatched_items')
      .withSchema(APP)
      .where({ id })
      .select<UnmatchedItemRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'BNK_ITEM_NOT_FOUND',
        message: 'Unmatched item was not found.',
      });
    }

    return row;
  }

  private async lock(
    trx: Knex.Transaction,
    id: string,
  ): Promise<UnmatchedItemRow> {
    const row = await trx('bnk_unmatched_items')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<UnmatchedItemRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'BNK_ITEM_NOT_FOUND',
        message: 'Unmatched item was not found.',
      });
    }

    return row;
  }

  private async requireLine(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<StatementLineRow> {
    const row = await db('bnk_statement_lines')
      .withSchema(APP)
      .where({ id })
      .select<StatementLineRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'BNK_STATEMENT_LINE_NOT_FOUND',
        message: 'Statement line was not found.',
      });
    }

    return row;
  }
}
