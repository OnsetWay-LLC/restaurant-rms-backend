import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { ChequeBookRow, Paginated } from '../banking.types';
import {
  APP,
  BankingSupportService,
  isUniqueViolation,
} from '../common/bnk-support.service';
import type {
  CreateChequeBookDto,
  ListChequeBooksQueryDto,
  UpdateChequeBookDto,
} from '../dto/cheques.dto';

const VIEW = 'chq.cheque-book.view';
const CREATE = 'chq.cheque-book.create';
const CANCEL = 'chq.cheque-book.cancel';

/*
 * FR-CHQ-001 - cheque books: a number series per bank account. A number
 * is allocated under a row lock and never reused (BR-CHQ-02).
 */
@Injectable()
export class ChequeBooksService {
  constructor(private readonly support: BankingSupportService) {}

  async create(
    dto: CreateChequeBookDto,
    idempotencyKey: string,
    user: AuthenticatedUserContext,
  ): Promise<ChequeBookRow> {
    if (dto.series_end_no <= dto.series_start_no) {
      throw new UnprocessableEntityException({
        code: 'CHQ_INVALID_RANGE',
        message: 'series_end_no must be greater than series_start_no.',
      });
    }

    const db = this.support.db();

    try {
      const id = await db.transaction(async (trx) => {
        const bank = await this.support.findBank(trx, dto.bank_account_id, {
          forUpdate: true,
        });

        await this.support.assertWrite(user, CREATE, bank.branch_id);

        const again = await trx('chq_cheque_books')
          .withSchema(APP)
          .where({ idempotency_key: idempotencyKey })
          .select<ChequeBookRow[]>('*')
          .first();

        if (again) {
          if (
            again.bank_account_id !== bank.id ||
            Number(again.series_start_no) !== dto.series_start_no
          ) {
            throw new ConflictException({
              code: 'IDEMPOTENCY_KEY_REUSED',
              message:
                'This Idempotency-Key was used for a different operation.',
            });
          }

          return again.id;
        }

        this.support.assertBankActive(bank);

        const overlap = await trx('chq_cheque_books')
          .withSchema(APP)
          .where({ bank_account_id: bank.id })
          .whereNot({ status: 'cancelled' })
          .andWhere('series_start_no', '<=', dto.series_end_no)
          .andWhere('series_end_no', '>=', dto.series_start_no)
          .select<{ id: string }[]>('id')
          .first();

        if (overlap) {
          throw new UnprocessableEntityException({
            code: 'CHQ_BOOK_RANGE_OVERLAP',
            message:
              'The number series overlaps another cheque book of this bank account.',
            cheque_book_id: overlap.id,
          });
        }

        const [created] = await trx('chq_cheque_books')
          .withSchema(APP)
          .insert({
            bank_account_id: bank.id,
            name: dto.name?.trim() || null,
            series_start_no: dto.series_start_no,
            series_end_no: dto.series_end_no,
            current_no: dto.series_start_no,
            notes: dto.notes?.trim() || null,
            idempotency_key: idempotencyKey,
            created_by: user.claims.sub,
          })
          .returning<{ id: string }[]>('id');

        await this.support.event(
          trx,
          'chq_cheque_book',
          created.id,
          'cheque_book.created',
          user.claims.sub,
          {
            start: dto.series_start_no,
            end: dto.series_end_no,
          },
        );

        return created.id;
      });

      return await this.require(db, id);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'This Idempotency-Key was already used.',
        });
      }

      throw error;
    }
  }

  async update(
    id: string,
    dto: UpdateChequeBookDto,
    user: AuthenticatedUserContext,
  ): Promise<ChequeBookRow> {
    const db = this.support.db();
    const book = await this.require(db, id);
    const bank = await this.support.findBank(db, book.bank_account_id);

    await this.support.assertWrite(user, CREATE, bank.branch_id);

    const patch: Record<string, unknown> = {};

    if (dto.name !== undefined) patch.name = dto.name.trim() || null;
    if (dto.notes !== undefined) patch.notes = dto.notes.trim() || null;

    if (Object.keys(patch).length > 0) {
      await db('chq_cheque_books').withSchema(APP).where({ id }).update(patch);
    }

    return this.require(db, id);
  }

  /* a lost / damaged book: no new cheque, issued ones are untouched */
  async cancel(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
  ): Promise<ChequeBookRow> {
    const db = this.support.db();

    await db.transaction(async (trx) => {
      const book = await trx('chq_cheque_books')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .select<ChequeBookRow[]>('*')
        .first();

      if (!book) throw this.notFound();

      const bank = await this.support.findBank(trx, book.bank_account_id);

      await this.support.assertWrite(user, CANCEL, bank.branch_id);

      if (book.status === 'cancelled') return;

      await trx('chq_cheque_books').withSchema(APP).where({ id }).update({
        status: 'cancelled',
        cancelled_by: user.claims.sub,
        cancelled_at: trx.fn.now(),
        cancel_reason: reason,
      });
      await this.support.event(
        trx,
        'chq_cheque_book',
        id,
        'cheque_book.cancelled',
        user.claims.sub,
        { reason },
      );
    });

    return this.require(db, id);
  }

  async get(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<ChequeBookRow> {
    const book = await this.require(this.support.db(), id);
    const bank = await this.support.findBank(
      this.support.db(),
      book.bank_account_id,
    );

    await this.support.assertRead(user, VIEW, bank.branch_id);

    return book;
  }

  async list(
    query: ListChequeBooksQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<Paginated<ChequeBookRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const readable = await this.support.readableBooks(user, VIEW);
    const base = this.support
      .db()('chq_cheque_books as c')
      .withSchema(APP)
      .join('bnk_bank_accounts as b', 'b.id', 'c.bank_account_id')
      .whereIn('b.branch_id', readable);

    if (query.bank_account_id)
      base.andWhere('c.bank_account_id', query.bank_account_id);
    if (query.status) base.andWhere('c.status', query.status);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('c.id as count');
    const items = await base
      .clone()
      .select<ChequeBookRow[]>('c.*')
      .orderBy('c.created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(count), page, limit };
  }

  private async require(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<ChequeBookRow> {
    const row = await db('chq_cheque_books')
      .withSchema(APP)
      .where({ id })
      .select<ChequeBookRow[]>('*')
      .first();

    if (!row) throw this.notFound();

    return row;
  }

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'CHQ_BOOK_NOT_FOUND',
      message: 'Cheque book was not found.',
    });
  }
}
