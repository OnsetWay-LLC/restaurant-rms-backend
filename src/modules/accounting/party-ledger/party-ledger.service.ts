import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { BookAccessService } from '../books/book-access.service';
import { BooksService } from '../books/books.service';
import { isValidDate } from '../fiscal/fiscal-calendar';
import { FiscalService } from '../fiscal/fiscal.service';

import type {
  PartyBalancesQueryDto,
  PartyStatementQueryDto,
} from './dto/party-ledger-query.dto';
import { PartyLedgerRepository } from './party-ledger.repository';
import type { LedgerLineRow } from './party-ledger.repository';
import type {
  AgingBuckets,
  PartyBalanceRow,
  PartyBalancesView,
  PartyLedgerLine,
  PartyLedgerType,
  PartyStatement,
} from './party-ledger.types';

const DP = 4;
const PERMISSION = 'acc.general-ledger.view';
const DAY_MS = 24 * 60 * 60 * 1000;

function fmt(value: Decimal): string {
  return value.toFixed(DP);
}

function emptyBuckets(): Record<keyof AgingBuckets, Decimal> {
  return {
    d0_30: new Decimal(0),
    d31_60: new Decimal(0),
    d61_90: new Decimal(0),
    d91_plus: new Decimal(0),
  };
}

function bucketOf(days: number): keyof AgingBuckets {
  if (days <= 30) return 'd0_30';
  if (days <= 60) return 'd31_60';
  if (days <= 90) return 'd61_90';

  return 'd91_plus';
}

function daysBetween(from: string, to: string): number {
  return Math.max(0, Math.floor((Date.parse(to) - Date.parse(from)) / DAY_MS));
}

/*
 * Open items by age, oldest settled first (FIFO): the natural side of
 * the account creates open items, the opposite side settles them; what
 * is settled beyond the open items stays as "unapplied" and is used
 * against the next natural item.
 */
export function ageItems(
  lines: Pick<LedgerLineRow, 'entry_date' | 'debit' | 'credit'>[],
  naturalSide: 'debit' | 'credit',
  asOf: string,
): { buckets: Record<keyof AgingBuckets, Decimal>; unapplied: Decimal } {
  const queue: { date: string; remaining: Decimal }[] = [];
  let pool = new Decimal(0);

  for (const line of lines) {
    const natural = new Decimal(
      naturalSide === 'debit' ? line.debit : line.credit,
    );
    const opposite = new Decimal(
      naturalSide === 'debit' ? line.credit : line.debit,
    );

    if (natural.gt(0)) {
      let remaining = natural;

      if (pool.gt(0)) {
        const used = Decimal.min(pool, remaining);

        pool = pool.minus(used);
        remaining = remaining.minus(used);
      }

      if (remaining.gt(0)) {
        queue.push({ date: line.entry_date, remaining });
      }
    }

    if (opposite.gt(0)) {
      let remaining = opposite;

      while (remaining.gt(0) && queue.length > 0) {
        const head = queue[0];
        const used = Decimal.min(head.remaining, remaining);

        head.remaining = head.remaining.minus(used);
        remaining = remaining.minus(used);

        if (head.remaining.isZero()) queue.shift();
      }

      if (remaining.gt(0)) pool = pool.plus(remaining);
    }
  }

  const buckets = emptyBuckets();

  for (const item of queue) {
    const key = bucketOf(daysBetween(item.date, asOf));

    buckets[key] = buckets[key].plus(item.remaining);
  }

  return { buckets, unapplied: pool };
}

/*
 * Checklist item #7 — statement of account and aging for suppliers
 * (what we owe) and delivery companies (what they owe us), from each
 * party's own account in the book.
 */
@Injectable()
export class PartyLedgerService {
  constructor(
    private readonly repository: PartyLedgerRepository,
    private readonly booksService: BooksService,
    private readonly access: BookAccessService,
    private readonly fiscalService: FiscalService,
  ) {}

  private naturalSide(type: PartyLedgerType): 'debit' | 'credit' {
    return type === 'supplier' ? 'credit' : 'debit';
  }

  async getStatement(
    type: PartyLedgerType,
    partyId: string,
    query: PartyStatementQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<PartyStatement> {
    this.assertRange(query.from, query.to);

    const bookId =
      query.book_branch_id ?? (await this.booksService.motherBranchId());

    await this.access.assertRead(user, PERMISSION, bookId);

    const [party] = await this.repository.listParties(type, bookId, partyId);

    if (!party) {
      throw new NotFoundException({
        code: 'PARTY_ACCOUNT_NOT_FOUND',
        message:
          'The party has no account in this book yet (nothing was posted for it).',
      });
    }

    const { to } = await this.fiscalService.reportEnd(query.to, query.from);
    const side = this.naturalSide(type);
    const sign = (debit: Decimal, credit: Decimal): Decimal =>
      side === 'debit' ? debit.minus(credit) : credit.minus(debit);
    const all = await this.repository.ledgerLines([party.account_id], to);

    let opening = new Decimal(0);
    let totalDebit = new Decimal(0);
    let totalCredit = new Decimal(0);
    let running = new Decimal(0);
    const lines: PartyLedgerLine[] = [];

    for (const row of all) {
      const debit = new Decimal(row.debit);
      const credit = new Decimal(row.credit);

      running = running.plus(sign(debit, credit));

      if (query.from && row.entry_date < query.from) {
        opening = running;
        continue;
      }

      totalDebit = totalDebit.plus(debit);
      totalCredit = totalCredit.plus(credit);
      lines.push({
        entry_id: row.entry_id,
        entry_number: row.entry_number,
        entry_date: row.entry_date,
        entry_type: row.entry_type,
        source_module: row.source_module,
        description: row.description,
        debit: fmt(debit),
        credit: fmt(credit),
        balance: fmt(running),
      });
    }

    return {
      party_type: type,
      party_id: party.party_id,
      party_code: party.code,
      party_name: party.name,
      book_branch_id: bookId,
      account: {
        id: party.account_id,
        code: party.account_code,
        name: party.account_name,
      },
      natural_side: side,
      from: query.from ?? null,
      to,
      opening_balance: fmt(opening),
      total_debit: fmt(totalDebit),
      total_credit: fmt(totalCredit),
      closing_balance: fmt(running),
      lines,
    };
  }

  async getBalances(
    type: PartyLedgerType,
    query: PartyBalancesQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<PartyBalancesView> {
    this.assertRange(undefined, query.as_of);

    const bookId =
      query.book_branch_id ?? (await this.booksService.motherBranchId());

    await this.access.assertRead(user, PERMISSION, bookId);

    const { to: asOf } = await this.fiscalService.reportEnd(query.as_of);
    const onlyOpen = query.only_open ?? true;
    const side = this.naturalSide(type);
    const parties = await this.repository.listParties(type, bookId);
    const lines = await this.repository.ledgerLines(
      parties.map((party) => party.account_id),
      asOf,
    );
    const byAccount = new Map<string, LedgerLineRow[]>();

    for (const line of lines) {
      byAccount.set(line.account_id, [
        ...(byAccount.get(line.account_id) ?? []),
        line,
      ]);
    }

    const items: PartyBalanceRow[] = [];
    const totalBuckets = emptyBuckets();
    let totalBalance = new Decimal(0);
    let totalUnapplied = new Decimal(0);

    for (const party of parties) {
      const rows = byAccount.get(party.account_id) ?? [];
      const balance = rows.reduce(
        (sum, row) =>
          side === 'debit'
            ? sum.plus(row.debit).minus(row.credit)
            : sum.plus(row.credit).minus(row.debit),
        new Decimal(0),
      );
      const { buckets, unapplied } = ageItems(rows, side, asOf);

      if (onlyOpen && balance.isZero() && unapplied.isZero()) continue;

      totalBalance = totalBalance.plus(balance);
      totalUnapplied = totalUnapplied.plus(unapplied);

      for (const key of Object.keys(buckets) as (keyof AgingBuckets)[]) {
        totalBuckets[key] = totalBuckets[key].plus(buckets[key]);
      }

      items.push({
        party_id: party.party_id,
        code: party.code,
        name: party.name,
        account_id: party.account_id,
        balance: fmt(balance),
        aging: this.format(buckets),
        unapplied: fmt(unapplied),
      });
    }

    return {
      party_type: type,
      book_branch_id: bookId,
      as_of: asOf,
      natural_side: side,
      items,
      totals: {
        balance: fmt(totalBalance),
        aging: this.format(totalBuckets),
        unapplied: fmt(totalUnapplied),
      },
    };
  }

  private format(buckets: Record<keyof AgingBuckets, Decimal>): AgingBuckets {
    return {
      d0_30: fmt(buckets.d0_30),
      d31_60: fmt(buckets.d31_60),
      d61_90: fmt(buckets.d61_90),
      d91_plus: fmt(buckets.d91_plus),
    };
  }

  private assertRange(from?: string, to?: string): void {
    for (const date of [from, to]) {
      if (date !== undefined && !isValidDate(date)) {
        throw new UnprocessableEntityException({
          code: 'INVALID_DATE',
          message: 'Dates must be real dates in YYYY-MM-DD format.',
        });
      }
    }

    if (from && to && from > to) {
      throw new UnprocessableEntityException({
        code: 'INVALID_DATE_RANGE',
        message: '`from` must be on or before `to`.',
      });
    }
  }
}
