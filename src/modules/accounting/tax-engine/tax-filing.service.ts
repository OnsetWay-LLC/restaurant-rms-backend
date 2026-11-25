import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';
import { isValidDate } from '../fiscal/fiscal-calendar';
import { TaxReturnsRepository } from '../tax-returns/tax-returns.repository';
import { TaxReturnsService } from '../tax-returns/tax-returns.service';
import type { TaxReturnDetail } from '../tax-returns/tax-returns.service';
import type { ReturnBox, TaxReturnRow } from '../tax-returns/tax-return.types';

import type {
  LockCheckQueryDto,
  ListLocksQueryDto,
  ReconciliationQueryDto,
  TaxCalendarQueryDto,
} from './dto/tax-filing.dto';
import { evaluateReturn } from './tax-engine';
import { TaxEngineRepository } from './tax-engine.repository';
import type { EventRow, LockRow } from './tax-engine.repository';
import type { TemplateDef } from './tax-engine.types';
import { TaxFactsService } from './tax-facts.service';
import { latePenalty, periodsOfYear } from './tax-calendar';
import type { LatePenalty } from './tax-calendar';
import { TaxPeriodLockService } from './tax-period-lock.service';
import { TaxTemplatesService } from './tax-templates.service';

const VIEW = 'acc.trial-balance.view';
const LOCK_RELEASE = 'acc.tax-lock.release';
const MATCH_TOLERANCE = new Decimal('0.01');
const Z = new Decimal(0);
const fmt = (d: Decimal): string =>
  d.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
const today = (): string => new Date().toISOString().slice(0, 10);

export type CalendarState =
  'not_started' | 'draft' | 'approved' | 'filed' | 'paid' | 'superseded';

export interface CalendarPeriod {
  from: string;
  to: string;
  due_date: string;
  state: CalendarState;
  return_id: string | null;
  net_payable: string | null;
  days_to_due: number;
  /* not filed and the due date has passed */
  overdue: boolean;
  late_penalty: LatePenalty | null;
}

export interface CalendarView {
  template: { code: string; version: number; name_ar: string; name_en: string };
  year: number;
  period_months: number;
  anchored_on: string | null;
  periods: CalendarPeriod[];
}

export interface ChainItem {
  id: string;
  return_type: string;
  status: string;
  amends_id: string | null;
  created_at: Date;
  approved_at: Date | null;
  net_payable: string | null;
  snapshot_hash: string | null;
  filing_reference: string | null;
}

export interface DiffChange {
  box: string;
  label_en: string;
  label_ar: string;
  column: 'value' | 'tax';
  before: string | null;
  after: string | null;
  delta: string;
}

export interface DiffView {
  return_id: string;
  against_id: string;
  changes: DiffChange[];
  net_payable: { before: string; after: string; delta: string };
}

export interface ReconciliationRow {
  key: string;
  label_en: string;
  label_ar: string;
  ledger: string;
  return: string;
  difference: string;
  status: 'matched' | 'differs';
  note_en: string;
}

export interface ReconciliationView {
  template: { code: string; version: number };
  period: { from: string; to: string };
  book_branch_id: string;
  rows: ReconciliationRow[];
  /* the output tax ledger reconciliation behind the sales rows */
  output_ledger: unknown;
  /* snapshot: the return side is the approved snapshot, the ledger side is the books now; live: both are calculated now */
  basis: 'snapshot' | 'live';
  complete: boolean;
  warnings: { code: string; message: string }[];
}

function bad(code: string, message: string): UnprocessableEntityException {
  return new UnprocessableEntityException({ code, message });
}

function amountOf(box: ReturnBox, col: 'value' | 'tax'): Decimal {
  const raw = box[col]?.amount;

  return raw === null || raw === undefined ? Z : new Decimal(raw);
}

/*
 * Filing helpers: the calendar of due dates, the audit trail, the
 * amendment chain and its differences, period locks and the
 * reconciliation of the return with the ledger.
 */
@Injectable()
export class TaxFilingService {
  constructor(
    private readonly repository: TaxEngineRepository,
    private readonly returnsRepo: TaxReturnsRepository,
    private readonly returns: TaxReturnsService,
    private readonly templates: TaxTemplatesService,
    private readonly facts: TaxFactsService,
    private readonly locks: TaxPeriodLockService,
    private readonly access: BookAccessService,
    private readonly booksService: BooksService,
  ) {}

  /* ------------------------------ calendar ---------------------------- */

  async calendar(
    query: TaxCalendarQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<CalendarView> {
    const bookId =
      query.book_branch_id ?? (await this.booksService.motherBranchId());

    await this.access.assertRead(user, VIEW, bookId);

    const def = await this.templates.activeByCode(query.template_code);
    const setting = await this.repository.taxPeriodSetting();
    const months = def.period_months ?? setting.months;

    if (months === null) {
      throw bad(
        'TAX_PERIOD_NOT_CONFIGURED',
        'The template has no period length and the owner tax setup has none either.',
      );
    }

    const anchor =
      setting.start !== null &&
      (setting.months === months || def.period_months === null)
        ? setting.start
        : null;
    const rows = await this.returnsRepo.list({
      book_branch_id: bookId,
      form_code: def.code,
    });
    const now = today();
    const periods = periodsOfYear(
      query.year,
      months,
      anchor,
      def.due_date_rule,
    ).map((p): CalendarPeriod => {
      const mine = rows.filter(
        (r) =>
          String(r.period_from).slice(0, 10) === p.from &&
          String(r.period_to).slice(0, 10) === p.to,
      );
      const row =
        mine.find((r) => r.status === 'approved') ??
        mine.find((r) => r.status === 'draft') ??
        mine.find((r) => r.status === 'superseded');
      const net = row?.snapshot?.net_payable ?? null;
      let state: CalendarState = 'not_started';

      if (row) {
        if (row.status === 'draft') state = 'draft';
        else if (row.status === 'superseded') state = 'superseded';
        else if (row.filing_reference)
          state =
            Number(net) > 0 &&
            Number(row.paid_amount ?? 0) + 0.0005 >= Number(net)
              ? 'paid'
              : 'filed';
        else state = 'approved';
      }

      const overdue = now > p.due_date && state !== 'filed' && state !== 'paid';
      const penalty =
        overdue &&
        def.penalty_rule &&
        row?.status === 'approved' &&
        Number(net) > 0
          ? latePenalty(
              def.penalty_rule,
              Number(net) - Number(row.paid_amount ?? 0),
              p.due_date,
              now,
            )
          : null;

      return {
        from: p.from,
        to: p.to,
        due_date: p.due_date,
        state,
        return_id: row?.id ?? null,
        net_payable: net,
        days_to_due: Math.round(
          (Date.parse(p.due_date) - Date.parse(now)) / 86_400_000,
        ),
        overdue,
        late_penalty: penalty,
      };
    });

    return {
      template: {
        code: def.code,
        version: def.version,
        name_ar: def.name_ar,
        name_en: def.name_en,
      },
      year: query.year,
      period_months: months,
      anchored_on: anchor,
      periods,
    };
  }

  /* ------------------------------ audit trail ------------------------- */

  async events(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<{ items: EventRow[] }> {
    const row = await this.mustFind(id);

    await this.access.assertRead(user, VIEW, row.book_branch_id);

    return { items: await this.repository.eventsOf(id) };
  }

  /* ------------------------------ amendment chain --------------------- */

  async chain(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<{ items: ChainItem[] }> {
    const start = await this.mustFind(id);

    await this.access.assertRead(user, VIEW, start.book_branch_id);

    let root = start;
    const seen = new Set<string>([root.id]);

    while (root.amends_id && !seen.has(root.amends_id)) {
      const parent = await this.returnsRepo.findById(root.amends_id);

      if (!parent) break;

      root = parent;
      seen.add(root.id);
    }

    const out: TaxReturnRow[] = [root];
    let queue: string[] = [root.id];

    while (queue.length > 0) {
      const next: string[] = [];

      for (const parentId of queue) {
        for (const child of await this.repository.returnsAmending(parentId)) {
          const row = await this.returnsRepo.findById(child.id);

          if (row && !out.some((r) => r.id === row.id)) {
            out.push(row);
            next.push(row.id);
          }
        }
      }

      queue = next;
    }

    return {
      items: out.map((r) => ({
        id: r.id,
        return_type: r.return_type,
        status: r.status,
        amends_id: r.amends_id,
        created_at: r.created_at,
        approved_at: r.approved_at,
        net_payable: r.snapshot?.net_payable ?? null,
        snapshot_hash: r.snapshot_hash,
        filing_reference: r.filing_reference,
      })),
    };
  }

  async diff(
    id: string,
    against: string | undefined,
    user: AuthenticatedUserContext,
  ): Promise<DiffView> {
    const row = await this.mustFind(id);
    const otherId = against ?? row.amends_id;

    if (!otherId) {
      throw bad(
        'NO_COMPARISON_TARGET',
        'This return does not amend another one; give the return to compare with (against).',
      );
    }

    const [after, before]: TaxReturnDetail[] = await Promise.all([
      this.returns.get(id, user),
      this.returns.get(otherId, user),
    ]);
    const keys = new Map<string, ReturnBox>();
    const beforeBoxes = new Map(before.computed.boxes.map((b) => [b.key, b]));
    const afterBoxes = new Map(after.computed.boxes.map((b) => [b.key, b]));

    for (const b of [...before.computed.boxes, ...after.computed.boxes])
      keys.set(b.key, b);

    const changes: DiffChange[] = [];

    for (const key of keys.keys()) {
      const a = afterBoxes.get(key);
      const b = beforeBoxes.get(key);
      const meta = (a ?? b) as ReturnBox & {
        label_en?: string;
        label_ar?: string;
      };

      for (const col of ['value', 'tax'] as const) {
        const x = a?.[col]?.amount ?? null;
        const y = b?.[col]?.amount ?? null;

        if (x === null && y === null) continue;

        const delta = new Decimal(x ?? 0).minus(y ?? 0);

        if (!delta.isZero() || (x === null) !== (y === null)) {
          changes.push({
            box: key,
            label_en: meta.label_en ?? meta.label ?? key,
            label_ar: meta.label_ar ?? meta.label ?? key,
            column: col,
            before: y,
            after: x,
            delta: fmt(delta),
          });
        }
      }
    }

    return {
      return_id: id,
      against_id: otherId,
      changes,
      net_payable: {
        before: before.computed.net_payable,
        after: after.computed.net_payable,
        delta: fmt(
          new Decimal(after.computed.net_payable).minus(
            before.computed.net_payable,
          ),
        ),
      },
    };
  }

  /* ------------------------------ locks ------------------------------- */

  async listLocks(
    query: ListLocksQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<{ items: LockRow[]; enforced: boolean }> {
    const bookId =
      query.book_branch_id ?? (await this.booksService.motherBranchId());

    await this.access.assertRead(user, VIEW, bookId);

    return {
      items: await this.repository.listLocks({
        book_branch_id: bookId,
        state: query.state ?? 'active',
      }),
      enforced: await this.repository.enforceLocks(),
    };
  }

  async lockCheck(
    query: LockCheckQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<{ locked: boolean; locks: LockRow[] }> {
    if (!isValidDate(query.date))
      throw bad('INVALID_DATE', 'date must be a real date.');

    const bookId =
      query.book_branch_id ?? (await this.booksService.motherBranchId());

    await this.access.assertRead(user, VIEW, bookId);

    const locks = await this.locks.locksCovering(bookId, query.date);

    return { locked: locks.length > 0, locks };
  }

  async releaseLock(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
  ): Promise<{ released: true }> {
    if (!this.access.isRestaurantWide(user, LOCK_RELEASE)) {
      throw new ForbiddenException({
        code: 'SCOPE_OUT_OF_BOUNDS',
        message: 'Releasing a tax period lock needs restaurant-wide access.',
      });
    }

    const lock = await this.repository.findLock(id);

    if (!lock)
      throw new NotFoundException({
        code: 'LOCK_NOT_FOUND',
        message: 'Lock was not found.',
      });

    await this.repository.transaction(async (trx) => {
      if (
        (await this.repository.releaseLock(
          trx,
          id,
          user.claims.sub,
          reason.trim(),
        )) === 0
      ) {
        throw new ConflictException({
          code: 'LOCK_ALREADY_RELEASED',
          message: 'The lock is already released.',
        });
      }

      await this.repository.addEvent(
        trx,
        lock.return_id,
        'lock_released',
        user.claims.sub,
        {
          lock_id: id,
          reason: reason.trim(),
        },
      );
    });

    return { released: true };
  }

  /* ------------------------------ reconciliation ---------------------- */

  /*
   * The return against the general ledger for the same period: output
   * tax, input tax, net sales and the net for the period. A difference is
   * not an error by itself (tax not yet reviewed, tax charged outside the
   * documents, adjustments); the notes say where to look.
   */
  async reconciliation(
    query: ReconciliationQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<ReconciliationView> {
    if (
      !isValidDate(query.from) ||
      !isValidDate(query.to) ||
      query.from > query.to
    ) {
      throw bad(
        'INVALID_DATE_RANGE',
        'The period must be real dates with from on or before to.',
      );
    }

    const bookId =
      query.book_branch_id ?? (await this.booksService.motherBranchId());

    await this.access.assertRead(user, VIEW, bookId);

    const live = await this.returnsRepo.findLive(
      query.form,
      bookId,
      query.from,
      query.to,
    );
    const def: TemplateDef = live?.template_id
      ? await this.templates.defById(live.template_id)
      : await this.templates.activeByCode(query.form);
    const facts = await this.facts.build(
      def,
      bookId,
      { from: query.from, to: query.to, branch_id: query.branch_id },
      user,
    );
    const result = evaluateReturn(def, facts, live?.manual_inputs ?? {});
    const byKey = new Map(def.boxes.map((b) => [b.key, b]));
    const frozen = live?.status === 'approved' && live.snapshot !== null;
    const boxes: ReturnBox[] =
      live?.status === 'approved' && live.snapshot
        ? live.snapshot.boxes
        : result.boxes;
    const sumBoxes = (col: 'value' | 'tax', sources: string[]): Decimal =>
      boxes
        .filter((b) => {
          const spec = byKey.get(b.key)?.[col];

          return (
            !b.memo &&
            spec?.kind === 'data' &&
            spec.source !== undefined &&
            sources.includes(spec.source)
          );
        })
        .reduce((acc, b) => acc.plus(amountOf(b, col)), Z);

    const outputReturn = sumBoxes('tax', ['sales.taxable']);
    const inputReturn = sumBoxes('tax', [
      'purchases.taxable',
      'imports.taxable',
      'imports.services',
    ]);
    const salesReturn = sumBoxes('value', [
      'sales.taxable',
      'sales.zero_rated',
      'sales.export',
      'sales.non_taxable',
      'sales.exempt',
    ]);
    const row = (
      key: string,
      en: string,
      ar: string,
      ledger: Decimal,
      ret: Decimal,
      note: string,
    ): ReconciliationRow => ({
      key,
      label_en: en,
      label_ar: ar,
      ledger: fmt(ledger),
      return: fmt(ret),
      difference: fmt(ret.minus(ledger)),
      status: ret.minus(ledger).abs().lte(MATCH_TOLERANCE)
        ? 'matched'
        : 'differs',
      note_en: note,
    });
    const glOut = new Decimal(facts.gl.output_tax);
    const glIn = new Decimal(facts.gl.input_tax);

    return {
      template: { code: def.code, version: def.version },
      period: { from: query.from, to: query.to },
      book_branch_id: bookId,
      rows: [
        row(
          'output_tax',
          'Output tax',
          'ضريبة المبيعات المحصلة',
          glOut,
          outputReturn,
          'Ledger: net credits on the output tax accounts. A difference is bill rounding, manual entries on the account, or lines without a tax group (see the output ledger reconciliation).',
        ),
        row(
          'input_tax',
          'Input tax',
          'ضريبة المشتريات المخصومة',
          glIn,
          inputReturn,
          'Ledger: net debits on the input tax accounts. A difference is tax of documents not yet reviewed or not eligible, tax posted outside purchase documents, or deferred import tax.',
        ),
        row(
          'net_sales',
          'Net sales',
          'صافي المبيعات',
          new Decimal(facts.gl.net_sales),
          salesReturn,
          'Ledger: sales accounts net of discounts and returns. The return counts the document lines; service charge and sales posted outside documents explain a difference.',
        ),
        row(
          'net_for_period',
          'Net tax for the period (output − input)',
          'صافي الضريبة للفترة (مخرجات − مدخلات)',
          glOut.minus(glIn),
          new Decimal(
            live?.status === 'approved' && live.snapshot
              ? live.snapshot.net_payable
              : result.net_payable,
          ),
          'The return net payable also contains adjustments, special tax and the credit brought forward, so it differs from the ledger movement by design when those exist.',
        ),
      ],
      output_ledger: facts.sales.ledger ?? null,
      basis: frozen ? 'snapshot' : 'live',
      complete: result.complete,
      warnings: result.warnings.map((w) => ({
        code: w.code,
        message: w.message,
      })),
    };
  }

  /* ------------------------------ helpers ----------------------------- */

  private async mustFind(id: string): Promise<TaxReturnRow> {
    const row = await this.returnsRepo.findById(id);

    if (!row)
      throw new NotFoundException({
        code: 'TAX_RETURN_NOT_FOUND',
        message: 'Tax return was not found.',
      });

    return row;
  }
}
