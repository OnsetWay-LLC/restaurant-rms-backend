import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
  ConflictException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';
import { isValidDate } from '../fiscal/fiscal-calendar';

import type {
  ListAdjustmentsQueryDto,
  TaxAdjustmentDto,
} from './dto/tax-customs.dto';
import { TaxEngineRepository } from './tax-engine.repository';
import type { AdjustmentRow } from './tax-engine.repository';
import { TaxPeriodLockService } from './tax-period-lock.service';

const VIEW = 'acc.trial-balance.view';
const MANAGE = 'acc.tax-adjustment.manage';

/*
 * Tax adjustments register: amounts the registrant (or the department)
 * owes the other side outside the period's documents (boxes 12 / 13 of
 * the sales tax return). The return reads the active movements of its
 * period; a voided movement is kept for the audit trail.
 */
@Injectable()
export class TaxAdjustmentsService {
  constructor(
    private readonly repository: TaxEngineRepository,
    private readonly locks: TaxPeriodLockService,
    private readonly access: BookAccessService,
    private readonly booksService: BooksService,
  ) {}

  async list(
    query: ListAdjustmentsQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<{ items: AdjustmentRow[] }> {
    const bookId =
      query.book_branch_id ?? (await this.booksService.motherBranchId());

    await this.access.assertRead(user, VIEW, bookId);

    return {
      items: await this.repository.listAdjustments({
        ...query,
        book_branch_id: bookId,
      }),
    };
  }

  async create(
    dto: TaxAdjustmentDto,
    user: AuthenticatedUserContext,
  ): Promise<AdjustmentRow> {
    const bookId =
      dto.book_branch_id ?? (await this.booksService.motherBranchId());
    const motherId = await this.booksService.motherBranchIdOrNull();

    this.access.assertWrite(user, MANAGE, bookId, motherId);

    if (!isValidDate(dto.adjustment_date)) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE',
        message: 'adjustment_date must be a real date.',
      });
    }

    if (!(await this.repository.templateExists(dto.template_code))) {
      throw new UnprocessableEntityException({
        code: 'TEMPLATE_NOT_FOUND',
        message: `No tax return template has the code ${dto.template_code}.`,
      });
    }

    await this.locks.assertDateOpen(bookId, dto.adjustment_date);

    return this.repository.transaction((trx) =>
      this.repository.insertAdjustment(trx, {
        book_branch_id: bookId,
        branch_id: dto.branch_id ?? null,
        template_code: dto.template_code,
        direction: dto.direction,
        adjustment_date: dto.adjustment_date,
        amount: dto.amount,
        reason: dto.reason.trim(),
        reference: dto.reference ?? null,
        created_by: user.claims.sub,
      }),
    );
  }

  async void(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
  ): Promise<AdjustmentRow> {
    const row = await this.repository.findAdjustment(id);

    if (!row)
      throw new NotFoundException({
        code: 'ADJUSTMENT_NOT_FOUND',
        message: 'Adjustment was not found.',
      });

    this.access.assertWrite(
      user,
      MANAGE,
      row.book_branch_id,
      await this.booksService.motherBranchIdOrNull(),
    );

    if (row.status === 'void') {
      throw new ConflictException({
        code: 'ADJUSTMENT_ALREADY_VOID',
        message: 'The adjustment is already void.',
      });
    }

    await this.locks.assertDateOpen(row.book_branch_id, row.adjustment_date);
    await this.repository.transaction((trx) =>
      this.repository.voidAdjustment(trx, id, user.claims.sub, reason.trim()),
    );

    const after = await this.repository.findAdjustment(id);

    return after ?? row;
  }
}
