import { createHash } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';
import { isValidDate } from '../fiscal/fiscal-calendar';
import { FiscalService } from '../fiscal/fiscal.service';
import { FinancialStatementsService } from '../reports/financial-statements.service';

import type {
  ListTaxReturnsQueryDto,
  SetInputReviewsDto,
  TaxReturnQueryDto,
} from './dto/tax-return.dto';
import { calculateReturn } from './tax-return-calculator';
import type {
  CalculatedReturn,
  ManualInputs,
  TaxReturnFormCode,
  TaxReturnRow,
} from './tax-return.types';
import { TaxReturnsRepository } from './tax-returns.repository';

const VIEW = 'acc.trial-balance.view';
const WRITE = 'acc.period.update';
const APPROVE = 'acc.period.approve';
/* both forms are the Jordanian ones; the country only picks which of the owner's rates are configured */
const FORM_COUNTRY = 'JO';

const GST_KEYS = new Set([
  '6.16',
  '6.10',
  '6.4',
  '6.x',
  '7',
  '8',
  '9',
  '10',
  '11',
  '1',
  '3.16',
  '3.10',
  '3.4',
  '3.x',
  '3.0',
  '3.S',
  '4',
  '5',
  '12',
  '13',
  '16',
  '17',
  '19',
]);
const SPECIAL_KEYS = new Set([
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
  '10',
  '11',
  '14',
]);
const AMOUNT = /^-?\d{1,14}(\.\d{1,4})?$/;

export interface TaxReturnDetail {
  return: TaxReturnRow | null;
  /* a draft is recalculated on every read; an approved return shows its snapshot */
  computed: CalculatedReturn;
  due_date_estimate: string;
  /* always false: nothing is sent to the authority from here */
  official_filing: false;
  notice: string;
}

const NOTICE =
  'Internal return. It is not an official filing and there is no integration with the authority’s portal: the accountant files it there and records the acknowledgement number here. Compare the boxes with the portal form (CED:PR15.F12 / F22) before filing.';

function dueDateOf(periodTo: string): string {
  const [y, m] = periodTo.split('-').map(Number);

  /* the payment is due in the month that follows the period (law 6/1994, art. 16) */
  return new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);
}

@Injectable()
export class TaxReturnsService {
  constructor(
    private readonly repository: TaxReturnsRepository,
    private readonly statements: FinancialStatementsService,
    private readonly fiscalService: FiscalService,
    private readonly booksService: BooksService,
    private readonly access: BookAccessService,
  ) {}

  /* GET /accounting/tax-returns/preview */
  async preview(
    query: TaxReturnQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    this.assertRange(query.from, query.to);

    const bookId = await this.bookFor(query.book_branch_id);

    await this.access.assertRead(user, VIEW, bookId);

    const live = await this.repository.findLive(
      query.form,
      bookId,
      query.from,
      query.to,
    );

    return this.detail(
      live ?? null,
      query.form,
      bookId,
      query,
      live?.manual_inputs ?? {},
      user,
    );
  }

  async list(
    query: ListTaxReturnsQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<TaxReturnRow[]> {
    const bookId =
      query.book_branch_id ?? (await this.booksService.motherBranchId());

    await this.access.assertRead(user, VIEW, bookId);

    return this.repository.list({ ...query, book_branch_id: bookId });
  }

  async get(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    const row = await this.mustFind(id);

    await this.access.assertRead(user, VIEW, row.book_branch_id);

    return this.detail(
      row,
      row.form_code,
      row.book_branch_id,
      {
        form: row.form_code,
        from: row.period_from,
        to: row.period_to,
        branch_id: row.branch_id ?? undefined,
      },
      row.manual_inputs,
      user,
    );
  }

  /* PUT /accounting/tax-returns/draft — creates or updates the draft of the period */
  async saveDraft(
    dto: TaxReturnQueryDto & { manual_inputs: ManualInputs },
    user: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    this.assertRange(dto.from, dto.to);

    const bookId = await this.bookFor(dto.book_branch_id);
    const motherId = await this.booksService.motherBranchIdOrNull();

    this.access.assertWrite(user, WRITE, bookId, motherId);
    this.assertInputs(dto.form, dto.manual_inputs);

    const row = await this.repository.transaction(async (trx) => {
      const live = await this.repository.findLive(
        dto.form,
        bookId,
        dto.from,
        dto.to,
        trx,
      );

      if (live && live.status === 'approved') {
        throw new ConflictException({
          code: 'TAX_RETURN_ALREADY_APPROVED',
          message:
            'This period already has an approved return; amend it instead.',
          return_id: live.id,
        });
      }

      if (live) {
        await this.repository.update(trx, live.id, {
          manual_inputs: JSON.stringify(dto.manual_inputs),
        });

        return { ...live, manual_inputs: dto.manual_inputs };
      }

      return this.repository.insert(trx, {
        form_code: dto.form,
        book_branch_id: bookId,
        branch_id: dto.branch_id ?? null,
        period_from: dto.from,
        period_to: dto.to,
        status: 'draft',
        manual_inputs: dto.manual_inputs,
        created_by: user.claims.sub,
      });
    });

    return this.detail(row, dto.form, bookId, dto, row.manual_inputs, user);
  }

  /*
   * POST …/actions/approve — freezes the figures. Refused while a box
   * still has no source; approved by someone other than the creator
   * (unless the accounting setting allows self-approval).
   */
  async approve(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    const actor = user.claims.sub;
    const preRow = await this.mustFind(id);
    const motherId = await this.booksService.motherBranchIdOrNull();

    this.access.assertWrite(user, APPROVE, preRow.book_branch_id, motherId);

    await this.repository.transaction(async (trx) => {
      const row = await this.repository.lockById(trx, id);

      if (!row || row.status !== 'draft') {
        throw new ConflictException({
          code: 'TAX_RETURN_NOT_DRAFT',
          message: 'Only a draft return can be approved.',
        });
      }

      const settings = await this.fiscalService.getSettingsRow(trx);

      if (row.created_by === actor && !settings.allow_self_approval) {
        throw new ForbiddenException({
          code: 'SELF_APPROVAL_NOT_ALLOWED',
          message: 'You cannot approve a return you prepared.',
        });
      }

      const computed = await this.compute(
        row.form_code,
        row.book_branch_id,
        {
          from: row.period_from,
          to: row.period_to,
          branch_id: row.branch_id ?? undefined,
        },
        row.manual_inputs,
        user,
      );

      if (!computed.complete) {
        throw new UnprocessableEntityException({
          code: 'TAX_RETURN_INCOMPLETE',
          message:
            'Some boxes have no source yet; complete them before approving.',
          warnings: computed.warnings,
          missing: computed.boxes
            .filter(
              (b) =>
                b.value?.source === 'needs_input' ||
                b.tax?.source === 'needs_input',
            )
            .map((b) => b.key),
        });
      }

      const snapshot = { ...computed, generated_at: new Date().toISOString() };
      const hash = createHash('sha256')
        .update(JSON.stringify(computed))
        .digest('hex');

      await this.repository.update(trx, id, {
        status: 'approved',
        snapshot: JSON.stringify(snapshot),
        snapshot_hash: hash,
        approved_by: actor,
        approved_at: trx.fn.now(),
      });

      /* an amendment supersedes the return it corrects */
      if (row.amends_id) {
        await this.repository.update(trx, row.amends_id, {
          status: 'superseded',
        });
      }
    });

    return this.get(id, user);
  }

  /* POST …/actions/amend — a new draft (type amended) from an approved return */
  async amend(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    const source = await this.mustFind(id);
    const motherId = await this.booksService.motherBranchIdOrNull();

    this.access.assertWrite(user, WRITE, source.book_branch_id, motherId);

    if (source.status !== 'approved') {
      throw new ConflictException({
        code: 'TAX_RETURN_NOT_APPROVED',
        message: 'Only an approved return can be amended.',
      });
    }

    const row = await this.repository.transaction(async (trx) => {
      const open = await trx<TaxReturnRow>('acc_tax_returns')
        .withSchema('app')
        .where({ amends_id: id, status: 'draft' })
        .first<TaxReturnRow | undefined>();

      if (open) {
        throw new ConflictException({
          code: 'AMENDMENT_EXISTS',
          message: 'There is already an amendment draft for this return.',
        });
      }

      return this.repository.insert(trx, {
        form_code: source.form_code,
        return_type: 'amended',
        amends_id: source.id,
        book_branch_id: source.book_branch_id,
        branch_id: source.branch_id,
        period_from: source.period_from,
        period_to: source.period_to,
        status: 'draft',
        manual_inputs: source.manual_inputs,
        created_by: user.claims.sub,
      });
    });

    return this.get(row.id, user);
  }

  /* POST …/actions/record-filing — the portal’s acknowledgement, typed in by hand */
  async recordFiling(
    id: string,
    reference: string,
    user: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    const row = await this.mustFind(id);
    const motherId = await this.booksService.motherBranchIdOrNull();

    this.access.assertWrite(user, WRITE, row.book_branch_id, motherId);

    if (row.status !== 'approved') {
      throw new ConflictException({
        code: 'TAX_RETURN_NOT_APPROVED',
        message: 'Only an approved return can be marked as filed.',
      });
    }

    if (row.filing_reference) {
      throw new ConflictException({
        code: 'TAX_RETURN_ALREADY_RECORDED',
        message: 'A filing reference was already recorded.',
      });
    }

    await this.repository.transaction((trx) =>
      this.repository.update(trx, id, {
        filing_reference: reference.trim(),
        filing_recorded_by: user.claims.sub,
        filing_recorded_at: trx.fn.now(),
      }),
    );

    return this.get(id, user);
  }

  /* PUT /accounting/tax-input-reviews — the accountant’s deduction decision */
  async setReviews(
    dto: SetInputReviewsDto,
    user: AuthenticatedUserContext,
  ): Promise<{ updated: number }> {
    if (!this.access.isRestaurantWide(user, WRITE)) {
      throw new ForbiddenException({
        code: 'SCOPE_OUT_OF_BOUNDS',
        message: 'Reviewing input tax needs restaurant-wide accounting access.',
      });
    }

    await this.repository.transaction(async (trx) => {
      for (const item of dto.items) {
        const doc = await this.repository.documentBook(
          item.document_type,
          item.document_id,
          trx,
        );

        if (!doc.exists || !doc.posted) {
          throw new UnprocessableEntityException({
            code: 'DOCUMENT_NOT_POSTED',
            message: 'Only posted purchase documents can be reviewed.',
            document_id: item.document_id,
          });
        }

        await this.repository.upsertReview(trx, {
          document_type: item.document_type,
          document_id: item.document_id,
          status: item.status,
          reason: item.reason?.trim() || null,
          reviewed_by: user.claims.sub,
        });
      }
    });

    return { updated: dto.items.length };
  }

  /* GET /accounting/tax-input-reviews/pending — documents waiting for the decision */
  async pendingReviews(
    query: {
      from: string;
      to: string;
      book_branch_id?: string;
      branch_id?: string;
    },
    user: AuthenticatedUserContext,
  ) {
    this.assertRange(query.from, query.to);

    const bookId = await this.bookFor(query.book_branch_id);

    await this.access.assertRead(user, VIEW, bookId);

    const lines = await this.repository.purchaseLines(
      bookId,
      query.from,
      query.to,
      query.branch_id ?? null,
    );
    const docs = new Map<
      string,
      {
        document_type: string;
        document_id: string;
        document_number: string;
        document_date: string;
        review_status: string;
        net_amount: number;
        tax_amount: number;
      }
    >();

    for (const line of lines) {
      const key = `${line.document_type}:${line.document_id}`;
      const doc = docs.get(key) ?? {
        document_type: line.document_type,
        document_id: line.document_id,
        document_number: line.document_number,
        document_date: line.document_date,
        review_status: line.review_status,
        net_amount: 0,
        tax_amount: 0,
      };

      doc.net_amount += Number(line.net_amount);
      doc.tax_amount += Number(line.tax_amount);
      docs.set(key, doc);
    }

    return {
      items: [...docs.values()]
        .filter((d) => d.review_status === 'unreviewed')
        .map((d) => ({
          ...d,
          net_amount: d.net_amount.toFixed(4),
          tax_amount: d.tax_amount.toFixed(4),
        })),
    };
  }

  /* ------------------------------ helpers ------------------------- */

  private async detail(
    row: TaxReturnRow | null,
    form: TaxReturnFormCode,
    bookId: string,
    query: Pick<TaxReturnQueryDto, 'from' | 'to' | 'branch_id'> & {
      form: TaxReturnFormCode;
    },
    manual: ManualInputs,
    user: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    const computed =
      row?.status === 'approved' && row.snapshot
        ? row.snapshot
        : await this.compute(form, bookId, query, manual, user);

    return {
      return: row,
      computed,
      due_date_estimate: dueDateOf(query.to),
      official_filing: false,
      notice: NOTICE,
    };
  }

  private async compute(
    form: TaxReturnFormCode,
    bookId: string,
    query: Pick<TaxReturnQueryDto, 'from' | 'to' | 'branch_id'>,
    manual: ManualInputs,
    user: AuthenticatedUserContext,
  ): Promise<CalculatedReturn> {
    const [ledger, purchases, rates, prior] = await Promise.all([
      this.statements.getTaxReturn(
        {
          book_branch_id: bookId,
          from: query.from,
          to: query.to,
          branch_id: query.branch_id,
        },
        user,
      ),
      this.repository.purchaseLines(
        bookId,
        query.from,
        query.to,
        query.branch_id ?? null,
      ),
      this.repository.configuredRates(FORM_COUNTRY, query.to),
      this.repository.priorApproved(form, bookId, query.from),
    ]);
    const carryBox = form === 'JO_GST' ? '18' : '15';
    const priorCarry =
      prior?.snapshot?.boxes.find((b) => b.key === carryBox)?.tax?.amount ??
      null;

    const result = calculateReturn({
      form,
      sales: { net: ledger.net_sales, tax: ledger.output_vat.net },
      configured_rates: rates,
      purchases,
      prior_carry: priorCarry,
      manual,
    });

    /* the ledger’s input VAT against the documents counted */
    const eligibleTax = purchases
      .filter((p) => p.review_status === 'eligible')
      .reduce((sum, p) => sum + Number(p.tax_amount), 0);

    result.warnings.push({
      code: 'INPUT_VAT_RECONCILIATION',
      message:
        'Ledger input VAT against the tax of the eligible documents (the difference is tax not yet reviewed, not eligible, or posted outside the documents).',
      details: {
        ledger_input_vat: ledger.input_vat.net,
        eligible_documents_tax: eligibleTax.toFixed(4),
        difference: (Number(ledger.input_vat.net) - eligibleTax).toFixed(4),
      },
    });

    if (!ledger.vat_accounts_mapped) {
      result.complete = false;
      result.warnings.push({
        code: 'VAT_ACCOUNTS_NOT_MAPPED',
        message: 'The book has no output / input VAT account mapped.',
      });
    }

    return result;
  }

  private assertInputs(form: TaxReturnFormCode, inputs: ManualInputs): void {
    const allowed = form === 'JO_GST' ? GST_KEYS : SPECIAL_KEYS;

    for (const [key, cols] of Object.entries(inputs)) {
      if (!allowed.has(key)) {
        throw new BadRequestException({
          code: 'UNKNOWN_BOX',
          message: `Box ${key} does not take a manual figure on this form.`,
        });
      }

      for (const [col, value] of Object.entries(cols ?? {})) {
        if (
          (col !== 'value' && col !== 'tax') ||
          (value !== '' && !AMOUNT.test(String(value)))
        ) {
          throw new BadRequestException({
            code: 'INVALID_AMOUNT',
            message: `Box ${key}: ${col} must be a number with up to 4 decimals.`,
          });
        }
      }
    }
  }

  private assertRange(from: string, to: string): void {
    if (!isValidDate(from) || !isValidDate(to) || from > to) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE_RANGE',
        message: 'The period must be real dates with from on or before to.',
      });
    }
  }

  private async bookFor(requested: string | undefined): Promise<string> {
    return requested ?? (await this.booksService.motherBranchId());
  }

  private async mustFind(id: string): Promise<TaxReturnRow> {
    const row = await this.repository.findById(id);

    if (!row) {
      throw new NotFoundException({
        code: 'TAX_RETURN_NOT_FOUND',
        message: 'Tax return was not found.',
      });
    }

    return row;
  }
}
