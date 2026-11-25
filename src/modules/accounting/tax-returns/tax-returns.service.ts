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
import { evaluateReturn } from '../tax-engine/tax-engine';
import { TaxEngineRepository } from '../tax-engine/tax-engine.repository';
import type { TemplateDef } from '../tax-engine/tax-engine.types';
import { TaxFactsService } from '../tax-engine/tax-facts.service';
import { TaxPeriodLockService } from '../tax-engine/tax-period-lock.service';
import { toCalculatedReturn } from '../tax-engine/tax-result';
import { TaxTemplatesService } from '../tax-engine/tax-templates.service';
import { dueDateOf, latePenalty } from '../tax-engine/tax-calendar';
import type { LatePenalty } from '../tax-engine/tax-calendar';

import type {
  ListTaxReturnsQueryDto,
  SetInputReviewsDto,
  TaxReturnQueryDto,
} from './dto/tax-return.dto';
import { taxReturnCsv } from './tax-return-csv';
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
const AMOUNT = /^-?\d{1,14}(\.\d{1,4})?$/;

export type PaymentState =
  'not_due' | 'unpaid' | 'partial' | 'paid' | 'refund_due' | 'nothing_due';

export interface PaymentView {
  state: PaymentState;
  net_payable: string;
  paid_amount: string;
  remaining: string;
  paid_on: string | null;
  payment_reference: string | null;
}

export interface TaxReturnDetail {
  return: TaxReturnRow | null;
  /* a draft is recalculated on every read; an approved return shows its snapshot */
  computed: CalculatedReturn;
  /* the due date by the template's rule (kept under its first name as well) */
  due_date_estimate: string;
  due_date: string;
  /* T2: the template the boxes come from */
  template: {
    code: string;
    version: number;
    name_ar: string;
    name_en: string;
    official_form_code: string | null;
    country_code: string;
  };
  /* T2: approved returns only */
  payment: PaymentView | null;
  late_penalty: LatePenalty | null;
  /* always false: nothing is sent to the authority from here */
  official_filing: false;
  notice: string;
}

const NOTICE =
  'Internal return. It is not an official filing and there is no integration with the authority’s portal: the accountant files it there and records the acknowledgement number here. Compare the boxes with the portal form before filing.';

const today = (): string => new Date().toISOString().slice(0, 10);

@Injectable()
export class TaxReturnsService {
  constructor(
    private readonly repository: TaxReturnsRepository,
    private readonly engineRepo: TaxEngineRepository,
    private readonly templates: TaxTemplatesService,
    private readonly facts: TaxFactsService,
    private readonly locks: TaxPeriodLockService,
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
    const def = await this.defFor(live ?? null, query.form);

    return this.detail(
      live ?? null,
      def,
      bookId,
      query,
      live?.manual_inputs ?? {},
      user,
    );
  }

  /* GET /accounting/tax-returns/:id/export?format=csv — the boxes and the supporting ledger totals */
  async exportCsv(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<{ filename: string; csv: string; rows: number }> {
    const detail = await this.get(id, user);
    const row = detail.return;
    const period = {
      from: row?.period_from ?? '',
      to: row?.period_to ?? '',
    };
    const file = taxReturnCsv(row, detail.computed, period);

    return {
      filename: `tax-return-${detail.computed.form_code}-${period.from}_${period.to}.csv`,
      csv: file.csv,
      rows: file.rows,
    };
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

    const def = await this.defFor(row, row.form_code);

    return this.detail(
      row,
      def,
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

    const existing = await this.repository.findLive(
      dto.form,
      bookId,
      dto.from,
      dto.to,
    );
    const def = await this.defFor(existing ?? null, dto.form);

    this.assertInputs(def, dto.manual_inputs);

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

      /* another return over some of the same days (an amendment may overlap the return it corrects) */
      const ignore = new Set<string>([live?.id ?? '', live?.amends_id ?? '']);
      const clash = (
        await this.engineRepo.overlappingReturns(
          def.code,
          bookId,
          dto.from,
          dto.to,
          trx,
        )
      ).filter((r) => !ignore.has(r.id));

      if (clash.length > 0) {
        throw new ConflictException({
          code: 'TAX_PERIOD_OVERLAPS_RETURN',
          message: 'Another return of this form covers some of these days.',
          returns: clash,
        });
      }

      await this.locks.assertRangeOpen(
        bookId,
        dto.from,
        dto.to,
        live?.amends_id ?? undefined,
        trx,
      );

      const due = dueDateOf(def.due_date_rule, dto.to);

      if (live) {
        await this.repository.update(trx, live.id, {
          manual_inputs: JSON.stringify(dto.manual_inputs),
          due_date: due,
        });
        await this.engineRepo.addEvent(
          trx,
          live.id,
          'draft_saved',
          user.claims.sub,
          {
            boxes_typed: Object.keys(dto.manual_inputs).length,
          },
        );

        return { ...live, manual_inputs: dto.manual_inputs, due_date: due };
      }

      const created = await this.repository.insert(trx, {
        form_code: dto.form,
        template_id: def.id,
        template_code: def.code,
        template_version: def.version,
        due_date: due,
        book_branch_id: bookId,
        branch_id: dto.branch_id ?? null,
        period_from: dto.from,
        period_to: dto.to,
        status: 'draft',
        manual_inputs: dto.manual_inputs,
        created_by: user.claims.sub,
      });

      await this.engineRepo.addEvent(
        trx,
        created.id,
        'created',
        user.claims.sub,
        {
          template: `${def.code} v${def.version}`,
          period: `${dto.from}..${dto.to}`,
        },
      );

      return created;
    });

    return this.detail(row, def, bookId, dto, row.manual_inputs, user);
  }

  /*
   * POST …/actions/approve — freezes the figures. Refused while a box
   * still has no source; approved by someone other than the creator
   * (unless the accounting setting allows self-approval). Locks the period.
   */
  async approve(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    const actor = user.claims.sub;
    const preRow = await this.mustFind(id);
    const motherId = await this.booksService.motherBranchIdOrNull();

    this.access.assertWrite(user, APPROVE, preRow.book_branch_id, motherId);

    const def = await this.defFor(preRow, preRow.form_code);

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
        def,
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
            'Some boxes have no source yet or a blocking check failed; complete them before approving.',
          warnings: computed.warnings,
          missing: computed.missing ?? [],
        });
      }

      /* no other approved return over the same days (the one this amends is replaced below) */
      const clash = (
        await this.engineRepo.overlappingReturns(
          def.code,
          row.book_branch_id,
          row.period_from,
          row.period_to,
          trx,
        )
      ).filter((r) => r.status === 'approved' && r.id !== row.amends_id);

      if (clash.length > 0) {
        throw new ConflictException({
          code: 'TAX_PERIOD_OVERLAPS_RETURN',
          message: 'An approved return of this form covers some of these days.',
          returns: clash,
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
        template_id: def.id,
        template_code: def.code,
        template_version: def.version,
        template_definition: JSON.stringify(def),
        due_date: dueDateOf(def.due_date_rule, row.period_to),
        approved_by: actor,
        approved_at: trx.fn.now(),
      });

      /* an amendment supersedes the return it corrects and takes over its lock */
      if (row.amends_id) {
        await this.repository.update(trx, row.amends_id, {
          status: 'superseded',
        });
        await this.engineRepo.releaseLocksOfReturn(
          trx,
          row.amends_id,
          actor,
          'Superseded by an approved amendment',
        );
        await this.engineRepo.addEvent(
          trx,
          row.amends_id,
          'superseded',
          actor,
          { by: id },
        );
      }

      await this.engineRepo.insertLock(trx, {
        book_branch_id: row.book_branch_id,
        template_code: def.code,
        period_from: row.period_from,
        period_to: row.period_to,
        return_id: id,
        locked_by: actor,
      });
      await this.engineRepo.addEvent(trx, id, 'approved', actor, {
        snapshot_hash: hash,
        net_payable: computed.net_payable,
        template: `${def.code} v${def.version}`,
      });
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

      const created = await this.repository.insert(trx, {
        form_code: source.form_code,
        template_id: source.template_id,
        template_code: source.template_code,
        template_version: source.template_version,
        due_date: source.due_date,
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

      await this.engineRepo.addEvent(
        trx,
        created.id,
        'created',
        user.claims.sub,
        { amends: source.id },
      );
      await this.engineRepo.addEvent(
        trx,
        source.id,
        'amendment_started',
        user.claims.sub,
        { amendment: created.id },
      );

      return created;
    });

    return this.get(row.id, user);
  }

  /* POST …/actions/refresh-template — a draft takes the template version that is active now */
  async refreshTemplate(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    const row = await this.mustFind(id);
    const motherId = await this.booksService.motherBranchIdOrNull();

    this.access.assertWrite(user, WRITE, row.book_branch_id, motherId);

    if (row.status !== 'draft') {
      throw new ConflictException({
        code: 'TAX_RETURN_NOT_DRAFT',
        message: 'Only a draft return can change its template.',
      });
    }

    const def = await this.templates.activeByCode(
      row.template_code ?? row.form_code,
    );

    this.assertInputs(def, row.manual_inputs);
    await this.repository.transaction(async (trx) => {
      await this.repository.update(trx, id, {
        template_id: def.id,
        template_code: def.code,
        template_version: def.version,
        due_date: dueDateOf(def.due_date_rule, row.period_to),
      });
      await this.engineRepo.addEvent(
        trx,
        id,
        'template_refreshed',
        user.claims.sub,
        {
          from_version: row.template_version,
          to_version: def.version,
        },
      );
    });

    return this.get(id, user);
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

    await this.repository.transaction(async (trx) => {
      await this.repository.update(trx, id, {
        filing_reference: reference.trim(),
        filing_recorded_by: user.claims.sub,
        filing_recorded_at: trx.fn.now(),
      });
      await this.engineRepo.addEvent(
        trx,
        id,
        'filing_recorded',
        user.claims.sub,
        { reference: reference.trim() },
      );
    });

    return this.get(id, user);
  }

  /* POST …/actions/record-payment — a payment to the authority (or its date) typed in by hand */
  async recordPayment(
    id: string,
    dto: { amount: string; paid_on: string; reference?: string },
    user: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    const row = await this.mustFind(id);
    const motherId = await this.booksService.motherBranchIdOrNull();

    this.access.assertWrite(user, WRITE, row.book_branch_id, motherId);

    if (row.status !== 'approved' || !row.snapshot) {
      throw new ConflictException({
        code: 'TAX_RETURN_NOT_APPROVED',
        message: 'A payment is recorded on an approved return.',
      });
    }

    if (!isValidDate(dto.paid_on) || dto.paid_on > today()) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE',
        message: 'paid_on must be a real date, not in the future.',
      });
    }

    const net = Number(row.snapshot.net_payable);

    if (!(net > 0)) {
      throw new ConflictException({
        code: 'NOTHING_TO_PAY',
        message: 'This return has no tax payable.',
      });
    }

    const total = Number(row.paid_amount ?? 0) + Number(dto.amount);

    if (total > net + 0.0005) {
      throw new UnprocessableEntityException({
        code: 'PAYMENT_EXCEEDS_DUE',
        message: 'The payments recorded would exceed the tax payable.',
        net_payable: row.snapshot.net_payable,
        already_paid: row.paid_amount ?? '0',
      });
    }

    await this.repository.transaction(async (trx) => {
      await this.repository.update(trx, id, {
        paid_amount: total.toFixed(4),
        paid_on: dto.paid_on,
        payment_reference: dto.reference ?? row.payment_reference,
        payment_recorded_by: user.claims.sub,
      });
      await this.engineRepo.addEvent(
        trx,
        id,
        'payment_recorded',
        user.claims.sub,
        {
          amount: dto.amount,
          paid_on: dto.paid_on,
          reference: dto.reference ?? null,
          total_paid: total.toFixed(4),
        },
      );
    });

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

    const motherId = await this.booksService.motherBranchIdOrNull();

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
            message: 'Only posted documents can be reviewed.',
            document_id: item.document_id,
          });
        }

        /* the decision changes an approved period's figures */
        const info = await this.engineRepo.reviewedDocumentDate(
          item.document_type,
          item.document_id,
        );

        const lockBook = info?.book_branch_id ?? motherId;

        if (info && lockBook)
          await this.locks.assertDateOpen(lockBook, info.date, trx);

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

    /* T2: posted customs declarations of the period that carry tax */
    const customs = await this.engineRepo.listCustoms({
      book_branch_id: bookId,
      from: query.from,
      to: query.to,
      status: 'posted',
    });

    return {
      items: [
        ...[...docs.values()]
          .filter((d) => d.review_status === 'unreviewed')
          .map((d) => ({
            ...d,
            net_amount: d.net_amount.toFixed(4),
            tax_amount: d.tax_amount.toFixed(4),
          })),
        ...customs
          .filter(
            (c) =>
              c.review_status === 'unreviewed' && Number(c.total_tax) !== 0,
          )
          .map((c) => ({
            document_type: 'customs_declaration',
            document_id: c.id,
            document_number: c.declaration_no,
            document_date: String(c.declaration_date).slice(0, 10),
            review_status: c.review_status,
            net_amount: c.total_value,
            tax_amount: c.total_tax,
          })),
      ],
    };
  }

  /* ------------------------------ helpers ------------------------- */

  /* the template a return is prepared with: the one it is pinned to, else the active one of its code */
  private async defFor(
    row: TaxReturnRow | null,
    form: TaxReturnFormCode,
  ): Promise<TemplateDef> {
    if (row?.template_id) return this.templates.defById(row.template_id);

    return this.templates.activeByCode(form);
  }

  private async detail(
    row: TaxReturnRow | null,
    def: TemplateDef,
    bookId: string,
    query: Pick<TaxReturnQueryDto, 'from' | 'to' | 'branch_id'> & {
      form: TaxReturnFormCode;
    },
    manual: ManualInputs,
    user: AuthenticatedUserContext,
  ): Promise<TaxReturnDetail> {
    const approved = row?.status === 'approved' && row.snapshot !== null;
    /* a superseded (amended) return keeps showing the figures it was approved with */
    const frozen =
      approved || (row?.status === 'superseded' && row.snapshot !== null);
    const computed =
      frozen && row?.snapshot
        ? row.snapshot
        : await this.compute(def, bookId, query, manual, user);

    if (!frozen && row?.template_id) {
      const active = await this.engineRepo.activeTemplate(def.code);

      if (active && active.id !== row.template_id) {
        computed.warnings.push({
          code: 'TEMPLATE_NEWER_AVAILABLE',
          message: `This draft uses ${def.code} version ${def.version}; version ${active.version} is active now. Use refresh-template to move the draft to it.`,
          details: {
            draft_version: def.version,
            active_version: active.version,
          },
        });
      }
    }

    const due = row?.due_date
      ? String(row.due_date).slice(0, 10)
      : dueDateOf(def.due_date_rule, query.to);
    const payment =
      approved && row ? this.paymentOf(row, computed.net_payable) : null;
    const rule = def.penalty_rule;
    let penalty: LatePenalty | null = null;

    if (payment && rule && Number(computed.net_payable) > 0) {
      const settled = payment.state === 'paid' && payment.paid_on !== null;

      penalty = latePenalty(
        rule,
        computed.net_payable,
        due,
        settled ? (payment.paid_on ?? today()) : today(),
      );
    }

    return {
      return: row,
      computed,
      due_date_estimate: due,
      due_date: due,
      template: {
        code: def.code,
        version: def.version,
        name_ar: def.name_ar,
        name_en: def.name_en,
        official_form_code: def.official_form_code,
        country_code: def.country_code,
      },
      payment,
      late_penalty: penalty,
      official_filing: false,
      notice: NOTICE,
    };
  }

  private paymentOf(row: TaxReturnRow, netPayable: string): PaymentView {
    const net = Number(netPayable);
    const paid = Number(row.paid_amount ?? 0);
    let state: PaymentState;

    if (net < 0) state = 'refund_due';
    else if (net === 0) state = 'nothing_due';
    else if (paid <= 0) state = 'unpaid';
    else if (paid + 0.0005 < net) state = 'partial';
    else state = 'paid';

    return {
      state,
      net_payable: netPayable,
      paid_amount: paid.toFixed(4),
      remaining: Math.max(0, net - paid).toFixed(4),
      paid_on: row.paid_on ? String(row.paid_on).slice(0, 10) : null,
      payment_reference: row.payment_reference,
    };
  }

  private async compute(
    def: TemplateDef,
    bookId: string,
    query: Pick<TaxReturnQueryDto, 'from' | 'to' | 'branch_id'>,
    manual: ManualInputs,
    user: AuthenticatedUserContext,
  ): Promise<CalculatedReturn> {
    const facts = await this.facts.build(def, bookId, query, user);

    return toCalculatedReturn(evaluateReturn(def, facts, manual), facts);
  }

  /* a typed figure goes to a box and column the template has */
  private assertInputs(def: TemplateDef, inputs: ManualInputs): void {
    const boxes = new Map(def.boxes.map((b) => [b.key, b]));

    for (const [key, cols] of Object.entries(inputs)) {
      const box = boxes.get(key);

      if (!box) {
        throw new BadRequestException({
          code: 'UNKNOWN_BOX',
          message: `Box ${key} does not exist on ${def.code}.`,
        });
      }

      for (const [col, value] of Object.entries(cols ?? {})) {
        if (col !== 'value' && col !== 'tax') {
          throw new BadRequestException({
            code: 'INVALID_AMOUNT',
            message: `Box ${key}: ${col} is not a column (use value or tax).`,
          });
        }

        if (box[col] === null) {
          throw new BadRequestException({
            code: 'UNKNOWN_BOX',
            message: `Box ${key} has no ${col} column on ${def.code}.`,
          });
        }

        if (value !== '' && !AMOUNT.test(String(value))) {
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
