import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';
import { isValidDate } from '../fiscal/fiscal-calendar';

import type {
  CustomsDeclarationDto,
  CustomsLineDto,
  ListCustomsQueryDto,
} from './dto/tax-customs.dto';
import { TaxEngineRepository } from './tax-engine.repository';
import type { CustomsLineRow, CustomsRow } from './tax-engine.repository';
import { TaxPeriodLockService } from './tax-period-lock.service';

export const CUSTOMS_VIEW = 'acc.tax-customs.view';
export const CUSTOMS_MANAGE = 'acc.tax-customs.manage';

export interface CustomsView {
  declaration: CustomsRow;
  lines: CustomsLineRow[];
  review: { status: string; reason: string | null };
  totals: { value: string; duty: string; tax: string; special_tax: string };
}

const fmt = (d: Decimal): string =>
  d.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);

function bad(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): UnprocessableEntityException {
  return new UnprocessableEntityException({ code, message, ...extra });
}

/*
 * Customs declarations register: the system source of the customs
 * boxes of the sales tax return (imports with tax, imported services,
 * zero-rated and exempt imports, deferred imports) and of the special
 * tax on imports. Exports are kept as evidence for the exports box.
 * The accounting of the goods stays in purchasing; this register feeds
 * the TAX RETURN only (no journal entry).
 */
@Injectable()
export class TaxCustomsService {
  constructor(
    private readonly repository: TaxEngineRepository,
    private readonly locks: TaxPeriodLockService,
    private readonly access: BookAccessService,
    private readonly booksService: BooksService,
  ) {}

  async list(
    query: ListCustomsQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<unknown> {
    const bookId =
      query.book_branch_id ?? (await this.booksService.motherBranchId());

    await this.access.assertRead(user, CUSTOMS_VIEW, bookId);

    return {
      items: await this.repository.listCustoms({
        ...query,
        book_branch_id: bookId,
      }),
    };
  }

  async get(id: string, user: AuthenticatedUserContext): Promise<CustomsView> {
    const row = await this.mustFind(id);

    await this.access.assertRead(user, CUSTOMS_VIEW, row.book_branch_id);

    return this.view(row);
  }

  async create(
    dto: CustomsDeclarationDto,
    user: AuthenticatedUserContext,
  ): Promise<CustomsView> {
    const bookId =
      dto.book_branch_id ?? (await this.booksService.motherBranchId());

    await this.assertWrite(user, bookId);

    const lines = await this.checkedLines(dto);

    await this.locks.assertDateOpen(bookId, dto.declaration_date);

    const id = await this.repository.transaction(async (trx) => {
      await this.assertUnique(bookId, dto, undefined);

      const newId = await this.repository.insertCustoms(trx, {
        ...this.header(dto),
        book_branch_id: bookId,
        status: 'draft',
        created_by: user.claims.sub,
      });

      await this.repository.replaceCustomsLines(
        trx,
        newId,
        lines.map((l) => ({ ...l, declaration_id: newId })),
      );

      return newId;
    });

    return this.view(await this.mustFind(id));
  }

  async update(
    id: string,
    dto: CustomsDeclarationDto,
    user: AuthenticatedUserContext,
  ): Promise<CustomsView> {
    const row = await this.mustFind(id);

    await this.assertWrite(user, row.book_branch_id);

    if (row.status !== 'draft') {
      throw new ConflictException({
        code: 'CUSTOMS_NOT_DRAFT',
        message: 'Only a draft declaration can be edited.',
      });
    }

    const lines = await this.checkedLines(dto);

    await this.locks.assertDateOpen(row.book_branch_id, dto.declaration_date);
    await this.repository.transaction(async (trx) => {
      await this.assertUnique(row.book_branch_id, dto, id);
      await this.repository.updateCustoms(trx, id, {
        ...this.header(dto),
        updated_by: user.claims.sub,
      });
      await this.repository.replaceCustomsLines(
        trx,
        id,
        lines.map((l) => ({ ...l, declaration_id: id })),
      );
    });

    return this.view(await this.mustFind(id));
  }

  async remove(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<{ deleted: true }> {
    const row = await this.mustFind(id);

    await this.assertWrite(user, row.book_branch_id);

    if (row.status !== 'draft') {
      throw new ConflictException({
        code: 'CUSTOMS_NOT_DRAFT',
        message: 'Only a draft declaration can be deleted; void a posted one.',
      });
    }

    await this.repository.transaction((trx) =>
      this.repository.deleteCustoms(trx, id),
    );

    return { deleted: true };
  }

  async post(id: string, user: AuthenticatedUserContext): Promise<CustomsView> {
    const row = await this.mustFind(id);

    await this.assertWrite(user, row.book_branch_id);
    await this.locks.assertDateOpen(row.book_branch_id, row.declaration_date);
    await this.repository.transaction(async (trx) => {
      const locked = await this.repository.lockCustoms(trx, id);

      if (!locked || locked.status !== 'draft') {
        throw new ConflictException({
          code: 'CUSTOMS_NOT_DRAFT',
          message: 'Only a draft declaration can be posted.',
        });
      }

      await this.repository.updateCustoms(trx, id, {
        status: 'posted',
        posted_by: user.claims.sub,
        posted_at: trx.fn.now(),
      });
    });

    return this.view(await this.mustFind(id));
  }

  async void(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
  ): Promise<CustomsView> {
    const row = await this.mustFind(id);

    await this.assertWrite(user, row.book_branch_id);
    await this.locks.assertDateOpen(row.book_branch_id, row.declaration_date);
    await this.repository.transaction(async (trx) => {
      const locked = await this.repository.lockCustoms(trx, id);

      if (!locked || locked.status !== 'posted') {
        throw new ConflictException({
          code: 'CUSTOMS_NOT_POSTED',
          message: 'Only a posted declaration can be voided.',
        });
      }

      await this.repository.updateCustoms(trx, id, {
        status: 'void',
        voided_by: user.claims.sub,
        voided_at: trx.fn.now(),
        void_reason: reason.trim(),
      });
    });

    return this.view(await this.mustFind(id));
  }

  /* ------------------------------ helpers ----------------------------- */

  private async assertWrite(
    user: AuthenticatedUserContext,
    bookId: string,
  ): Promise<void> {
    const motherId = await this.booksService.motherBranchIdOrNull();

    this.access.assertWrite(user, CUSTOMS_MANAGE, bookId, motherId);
  }

  private async mustFind(id: string): Promise<CustomsRow> {
    const row = await this.repository.findCustoms(id);

    if (!row)
      throw new NotFoundException({
        code: 'CUSTOMS_NOT_FOUND',
        message: 'Customs declaration was not found.',
      });

    return row;
  }

  private async view(row: CustomsRow): Promise<CustomsView> {
    const [lines, review] = await Promise.all([
      this.repository.customsLines(row.id),
      this.repository.reviewOfCustoms(row.id),
    ]);
    const sum = (pick: (l: CustomsLineRow) => string): string =>
      fmt(lines.reduce((acc, l) => acc.plus(pick(l)), new Decimal(0)));

    return {
      declaration: row,
      lines,
      review: review ?? { status: 'unreviewed', reason: null },
      totals: {
        value: sum((l) => l.value),
        duty: sum((l) => l.duty_amount),
        tax: sum((l) => l.tax_amount),
        special_tax: sum((l) => l.special_tax_amount),
      },
    };
  }

  private header(dto: CustomsDeclarationDto): Record<string, unknown> {
    const type = dto.declaration_type ?? 'import';

    return {
      branch_id: dto.branch_id ?? null,
      declaration_no: dto.declaration_no.trim(),
      declaration_type: type,
      declaration_date: dto.declaration_date,
      customs_center: dto.customs_center ?? null,
      supplier_name: dto.supplier_name ?? null,
      supplier_country: dto.supplier_country ?? null,
      currency_code: dto.currency_code ?? null,
      foreign_amount: dto.foreign_amount ?? null,
      exchange_rate: dto.exchange_rate ?? null,
      tax_deferred: type === 'import' ? (dto.tax_deferred ?? false) : false,
      deferral_decision_ref: dto.deferral_decision_ref ?? null,
      deferred_until: dto.deferred_until ?? null,
      pur_invoice_id: dto.pur_invoice_id ?? null,
      notes: dto.notes ?? null,
    };
  }

  private async assertUnique(
    bookId: string,
    dto: CustomsDeclarationDto,
    exceptId: string | undefined,
  ): Promise<void> {
    const same = (
      await this.repository.listCustoms({
        book_branch_id: bookId,
        declaration_type: dto.declaration_type ?? 'import',
        q: dto.declaration_no.trim(),
      })
    ).find(
      (d) =>
        d.declaration_no === dto.declaration_no.trim() && d.id !== exceptId,
    );

    if (same) {
      throw new ConflictException({
        code: 'CUSTOMS_NO_EXISTS',
        message:
          'A declaration with this number and type already exists in the book.',
        declaration_id: same.id,
      });
    }
  }

  /* validates the declaration and turns its lines into rows */
  private async checkedLines(
    dto: CustomsDeclarationDto,
  ): Promise<Record<string, unknown>[]> {
    if (!isValidDate(dto.declaration_date))
      throw bad('INVALID_DATE', 'declaration_date must be a real date.');

    if (dto.deferred_until && !isValidDate(dto.deferred_until)) {
      throw bad('INVALID_DATE', 'deferred_until must be a real date.');
    }

    const type = dto.declaration_type ?? 'import';

    if (dto.tax_deferred && type !== 'import') {
      throw bad(
        'DEFERRAL_ONLY_FOR_IMPORTS',
        'Only an import can have its tax payment deferred.',
      );
    }

    const out: Record<string, unknown>[] = [];

    for (const [index, line] of dto.lines.entries()) {
      out.push(await this.checkedLine(line, index + 1, type));
    }

    return out;
  }

  private async checkedLine(
    line: CustomsLineDto,
    lineNo: number,
    type: 'import' | 'imported_service' | 'export',
  ): Promise<Record<string, unknown>> {
    const value = new Decimal(line.value);
    let tax = new Decimal(line.tax_amount ?? 0);
    const rate = new Decimal(line.tax_rate ?? 0);

    if (line.treatment === 'standard' && type !== 'export') {
      if (line.tax_amount === undefined) {
        if (rate.isZero())
          throw bad(
            'CUSTOMS_TAX_REQUIRED',
            `Line ${lineNo}: a taxable line needs a tax rate or the tax amount.`,
          );

        tax = value.times(rate).dividedBy(100);
      }
    } else if (!tax.isZero()) {
      throw bad(
        'CUSTOMS_TAX_ON_NON_TAXABLE',
        `Line ${lineNo}: an exempt, zero-rated or export line carries no tax.`,
      );
    }

    if (line.special_group_id) {
      const group = await this.repository.findSpecialGroup(
        line.special_group_id,
      );

      if (!group || !group.is_active)
        throw bad(
          'SPECIAL_GROUP_NOT_FOUND',
          `Line ${lineNo}: the special-tax group does not exist or is inactive.`,
        );
    } else if (
      line.special_tax_amount &&
      !new Decimal(line.special_tax_amount).isZero()
    ) {
      throw bad(
        'SPECIAL_GROUP_REQUIRED',
        `Line ${lineNo}: special tax needs a special-tax group.`,
      );
    }

    return {
      line_no: lineNo,
      description: line.description ?? null,
      hs_code: line.hs_code ?? null,
      treatment: line.treatment,
      tax_group_code: line.tax_group_code ?? null,
      tax_rate: fmt(rate),
      value: fmt(value),
      duty_amount: line.duty_amount ?? '0',
      tax_amount: fmt(tax),
      special_group_id: line.special_group_id ?? null,
      special_tax_amount: line.special_tax_amount ?? '0',
      target: line.target ?? 'inventory',
    };
  }
}
