import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type {
  BankAccountRow,
  MatchRow,
  MatchRunResult,
  Paginated,
  StatementLineRow,
} from '../banking.types';
import { APP, BankingSupportService } from '../common/bnk-support.service';
import type {
  AutoMatchDto,
  CandidatesQueryDto,
  ListMatchesQueryDto,
  ManualMatchDto,
} from '../dto/banking.dto';

import {
  DEFAULT_THRESHOLD,
  DEFAULT_WINDOW_DAYS,
  fuzzyScore,
  runMatching,
} from './matching.engine';
import type { EngineBookLine, EngineStatementLine } from './matching.engine';

const VIEW = 'bnk.reconciliation.view';
const RUN = 'bnk.reconciliation.create';
const CONFIRM = 'bnk.reconciliation.approve';

/* how far from the statement dates a book movement is looked for */
const LOOKUP_DAYS = 45;

export interface BookLineView extends EngineBookLine {
  entry_number: string;
  entry_description: string | null;
}

export interface MatchCandidate extends BookLineView {
  score: number;
}

export interface MatchView extends MatchRow {
  statement_amount: string;
  statement_date: string;
  statement_reference: string | null;
  bank_account_id: string;
  entry_number: string;
  book_amount: string;
  book_date: string;
}

interface GatewayWindow {
  keyword: string;
  settlement_days: number;
}

/*
 * FR-BNK-006 - auto-matching of statement lines to the movements posted
 * on the bank's GL account (deposits, cheque clearances, vouchers,
 * gateway settlements ...). BR-BNK-06: a fuzzy match is final only at or
 * above the threshold (default 85). BR-BNK-07: re-running only looks at
 * lines that are still unmatched.
 */
@Injectable()
export class MatchingService {
  constructor(private readonly support: BankingSupportService) {}

  /* ------------------------------ auto ------------------------------ */

  async autoMatch(
    importId: string,
    dto: AutoMatchDto,
    user: AuthenticatedUserContext,
  ): Promise<MatchRunResult> {
    const db = this.support.db();
    const statementImport = await db('bnk_statement_imports')
      .withSchema(APP)
      .where({ id: importId })
      .select<
        { id: string; bank_account_id: string; voided_at: Date | null }[]
      >('id', 'bank_account_id', 'voided_at')
      .first();

    if (!statementImport) {
      throw new NotFoundException({
        code: 'BNK_IMPORT_NOT_FOUND',
        message: 'Statement import was not found.',
      });
    }

    if (statementImport.voided_at) {
      throw new ConflictException({
        code: 'BNK_IMPORT_VOIDED',
        message: 'The statement import is voided.',
      });
    }

    const threshold = dto.threshold ?? DEFAULT_THRESHOLD;

    return db.transaction(async (trx) => {
      const bank = await this.support.findBank(
        trx,
        statementImport.bank_account_id,
        {
          forUpdate: true,
        },
      );

      await this.support.assertWrite(user, RUN, bank.branch_id);

      const gateways = await trx('bnk_gateway_accounts')
        .withSchema(APP)
        .where({ bank_account_id: bank.id, is_active: true })
        .whereNotNull('statement_keyword')
        .select<GatewayWindow[]>(
          'statement_keyword as keyword',
          'settlement_days',
        );
      const lines = await trx('bnk_statement_lines as l')
        .withSchema(APP)
        .where('l.import_id', importId)
        .andWhere('l.match_status', 'unmatched')
        .whereNotExists(
          trx('bnk_unmatched_items as u')
            .withSchema(APP)
            .whereRaw('u.statement_line_id = l.id')
            .select(trx.raw('1')),
        )
        .select<StatementLineRow[]>('l.*')
        .orderBy('l.line_no');
      const engineLines: EngineStatementLine[] = lines.map((line) => ({
        id: line.id,
        txn_date: line.txn_date,
        amount: line.amount,
        reference: line.reference,
        description: line.description,
        window_days:
          dto.window_days ??
          this.gatewayWindow(gateways, line) ??
          DEFAULT_WINDOW_DAYS,
      }));

      if (engineLines.length === 0) {
        return {
          import_id: importId,
          threshold,
          processed: 0,
          matched: 0,
          suggested: 0,
          ambiguous: 0,
          unmatched: 0,
        };
      }

      const dates = engineLines.map((line) => line.txn_date).sort();
      const book = await this.bookLines(
        trx,
        bank,
        dates[0],
        dates[dates.length - 1],
        LOOKUP_DAYS,
      );
      const result = runMatching(engineLines, book, threshold);

      for (const decision of result.decisions) {
        await trx('bnk_reconciliation_matches')
          .withSchema(APP)
          .insert({
            statement_line_id: decision.statement_line_id,
            journal_line_id: decision.journal_line_id,
            match_method: decision.method,
            confidence_score: decision.score,
            status: decision.status,
            created_by: user.claims.sub,
            confirmed_at: decision.status === 'confirmed' ? trx.fn.now() : null,
          });
        await trx('bnk_statement_lines')
          .withSchema(APP)
          .where({ id: decision.statement_line_id })
          .update({
            match_status:
              decision.status === 'confirmed' ? 'matched' : 'partially_matched',
          });
      }

      await this.support.event(
        trx,
        'bnk_statement_import',
        importId,
        'auto_match.run',
        user.claims.sub,
        {
          threshold,
          decisions: result.decisions.length,
          ambiguous: result.ambiguous.length,
        },
      );

      return {
        import_id: importId,
        threshold,
        processed: engineLines.length,
        matched: result.decisions.filter((d) => d.status === 'confirmed')
          .length,
        suggested: result.decisions.filter((d) => d.status === 'suggested')
          .length,
        ambiguous: result.ambiguous.length,
        unmatched: result.unmatched.length,
      };
    });
  }

  /* ------------------------------ manual ---------------------------- */

  async candidates(
    statementLineId: string,
    query: CandidatesQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<MatchCandidate[]> {
    const db = this.support.db();
    const line = await this.requireLine(db, statementLineId);
    const bank = await this.support.findBank(db, line.bank_account_id);

    await this.support.assertRead(user, VIEW, bank.branch_id);

    const window = query.window_days ?? DEFAULT_WINDOW_DAYS;
    const book = await this.bookLines(
      db,
      bank,
      line.txn_date,
      line.txn_date,
      Math.max(window, 10),
    );
    const engineLine: EngineStatementLine = {
      id: line.id,
      txn_date: line.txn_date,
      amount: line.amount,
      reference: line.reference,
      description: line.description,
      window_days: Math.max(window, 10),
    };

    return book
      .map((item) => ({ ...item, score: fuzzyScore(engineLine, item) ?? 0 }))
      .filter((item) => new Decimal(item.amount).eq(line.amount))
      .sort((a, b) => b.score - a.score)
      .slice(0, 20);
  }

  async manualMatch(
    dto: ManualMatchDto,
    user: AuthenticatedUserContext,
  ): Promise<MatchView> {
    const db = this.support.db();
    const matchId = await db.transaction(async (trx) => {
      const line = await this.requireLine(trx, dto.statement_line_id);
      const bank = await this.support.findBank(trx, line.bank_account_id, {
        forUpdate: true,
      });

      await this.support.assertWrite(user, RUN, bank.branch_id);
      this.support.assertNotReconciled(bank, line.txn_date);

      const current = await trx('bnk_reconciliation_matches')
        .withSchema(APP)
        .where({ statement_line_id: line.id })
        .whereNot({ status: 'cancelled' })
        .select<MatchRow[]>('*')
        .first();

      if (current && current.status === 'confirmed') {
        throw new ConflictException({
          code: 'BNK_LINE_ALREADY_MATCHED',
          message: 'The statement line is already matched. Unmatch it first.',
          match_id: current.id,
        });
      }

      const book = await trx.raw<{
        rows: {
          amount: string;
          entry_date: string;
          status: string;
          reverses: string | null;
          account_id: string;
          used: boolean;
        }[];
      }>(
        `SELECT (l.debit - l.credit)::text AS amount, e.entry_date::text AS entry_date,
                e.status, e.reverses_entry_id AS reverses, l.account_id,
                EXISTS (SELECT 1 FROM ${APP}.bnk_reconciliation_matches m
                         WHERE m.journal_line_id = l.id AND m.status <> 'cancelled'
                           AND m.statement_line_id <> ?) AS used
           FROM ${APP}.acc_journal_lines l
           JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
          WHERE l.id = ?`,
        [line.id, dto.journal_line_id],
      );
      const target = book.rows[0];

      if (!target || target.account_id !== bank.gl_account_id) {
        throw new NotFoundException({
          code: 'BNK_BOOK_LINE_NOT_FOUND',
          message: 'The journal line is not a movement of this bank account.',
        });
      }

      if (target.status !== 'posted' || target.reverses) {
        throw new UnprocessableEntityException({
          code: 'BNK_BOOK_LINE_VOID',
          message: 'Reversed or voided movements cannot be matched.',
        });
      }

      if (target.used) {
        throw new ConflictException({
          code: 'BNK_BOOK_LINE_ALREADY_MATCHED',
          message:
            'The journal line is already matched to another statement line.',
        });
      }

      if (!new Decimal(target.amount).eq(line.amount)) {
        throw new UnprocessableEntityException({
          code: 'BNK_AMOUNT_MISMATCH',
          message:
            'The amounts differ. Classify the difference as an unmatched item instead.',
          statement_amount: new Decimal(line.amount).toFixed(4),
          book_amount: new Decimal(target.amount).toFixed(4),
        });
      }

      if (current) {
        await this.cancel(
          trx,
          current.id,
          'Replaced by a manual match',
          user.claims.sub,
        );
      }

      const [created] = await trx('bnk_reconciliation_matches')
        .withSchema(APP)
        .insert({
          statement_line_id: line.id,
          journal_line_id: dto.journal_line_id,
          match_method: 'manual',
          confidence_score: 100,
          status: 'confirmed',
          created_by: user.claims.sub,
          confirmed_by: user.claims.sub,
          confirmed_at: trx.fn.now(),
        })
        .returning<{ id: string }[]>('id');

      await trx('bnk_statement_lines')
        .withSchema(APP)
        .where({ id: line.id })
        .update({ match_status: 'matched' });
      await this.support.event(
        trx,
        'bnk_reconciliation_match',
        created.id,
        'match.manual',
        user.claims.sub,
      );

      return created.id;
    });

    return this.requireMatchView(matchId);
  }

  /* a fuzzy match below the threshold becomes final */
  async confirm(
    id: string,
    user: AuthenticatedUserContext,
  ): Promise<MatchView> {
    await this.support.db().transaction(async (trx) => {
      const match = await this.lockMatch(trx, id);
      const line = await this.requireLine(trx, match.statement_line_id);
      const bank = await this.support.findBank(trx, line.bank_account_id);

      await this.support.assertWrite(user, CONFIRM, bank.branch_id);

      if (match.status === 'confirmed') return;

      if (match.status !== 'suggested') {
        throw new ConflictException({
          code: 'BNK_MATCH_CANCELLED',
          message: 'The match was cancelled.',
        });
      }

      await trx('bnk_reconciliation_matches')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'confirmed',
          confirmed_by: user.claims.sub,
          confirmed_at: trx.fn.now(),
        });
      await trx('bnk_statement_lines')
        .withSchema(APP)
        .where({ id: line.id })
        .update({ match_status: 'matched' });
      await this.support.event(
        trx,
        'bnk_reconciliation_match',
        id,
        'match.confirmed',
        user.claims.sub,
      );
    });

    return this.requireMatchView(id);
  }

  async unmatch(
    id: string,
    reason: string,
    user: AuthenticatedUserContext,
  ): Promise<MatchView> {
    await this.support.db().transaction(async (trx) => {
      const match = await this.lockMatch(trx, id);
      const line = await this.requireLine(trx, match.statement_line_id);
      const bank = await this.support.findBank(trx, line.bank_account_id, {
        forUpdate: true,
      });

      await this.support.assertWrite(user, RUN, bank.branch_id);

      if (match.status === 'cancelled') return;

      if (match.match_method === 'adjustment') {
        throw new ConflictException({
          code: 'BNK_MATCH_IS_ADJUSTMENT',
          message:
            'This line was settled by a posted adjustment entry; it cannot be unmatched.',
        });
      }

      this.support.assertNotReconciled(bank, line.txn_date);
      await this.cancel(trx, id, reason, user.claims.sub);
      await trx('bnk_statement_lines')
        .withSchema(APP)
        .where({ id: line.id })
        .update({ match_status: 'unmatched' });
      await this.support.event(
        trx,
        'bnk_reconciliation_match',
        id,
        'match.cancelled',
        user.claims.sub,
        { reason },
      );
    });

    return this.requireMatchView(id);
  }

  async list(
    query: ListMatchesQueryDto,
    user: AuthenticatedUserContext,
  ): Promise<Paginated<MatchView>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const readable = await this.support.readableBooks(user, VIEW);
    const base = this.support
      .db()('bnk_reconciliation_matches as m')
      .withSchema(APP)
      .join('bnk_statement_lines as s', 's.id', 'm.statement_line_id')
      .join('bnk_bank_accounts as b', 'b.id', 's.bank_account_id')
      .whereIn('b.branch_id', readable);

    if (query.bank_account_id)
      base.andWhere('s.bank_account_id', query.bank_account_id);
    if (query.match_status) base.andWhere('m.status', query.match_status);

    const [{ count }] = await base
      .clone()
      .count<{ count: string }[]>('m.id as count');
    const rows = await base
      .clone()
      .select<{ id: string }[]>('m.id')
      .orderBy('m.created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);
    const items: MatchView[] = [];

    for (const row of rows) items.push(await this.requireMatchView(row.id));

    return { items, total: Number(count), page, limit };
  }

  /* ----------------------------- helpers ---------------------------- */

  private gatewayWindow(
    gateways: GatewayWindow[],
    line: StatementLineRow,
  ): number | null {
    const text =
      `${line.description ?? ''} ${line.reference ?? ''}`.toLowerCase();
    const hit = gateways.find((gateway) =>
      text.includes(gateway.keyword.toLowerCase()),
    );

    return hit ? hit.settlement_days : null;
  }

  /*
   * Movements of the bank GL account that can still be matched: posted,
   * not reversed, not a reversal, not already matched.
   */
  async bookLines(
    db: Knex | Knex.Transaction,
    bank: BankAccountRow,
    from: string,
    to: string,
    marginDays: number,
  ): Promise<BookLineView[]> {
    const result = await db.raw<{ rows: BookLineView[] }>(
      `SELECT l.id, e.entry_date::text AS entry_date, (l.debit - l.credit)::text AS amount,
              e.entry_number, e.description AS entry_description,
              trim(concat_ws(' ',
                e.description,
                l.description,
                (SELECT v.reference FROM ${APP}.acc_cash_vouchers v WHERE v.journal_entry_id = e.id LIMIT 1),
                (SELECT d.receipt_no FROM ${APP}.bnk_cash_deposits d WHERE d.journal_entry_id = e.id LIMIT 1),
                (SELECT string_agg(c.cheque_no::text, ' ')
                   FROM ${APP}.chq_issued_cheques c
                   LEFT JOIN ${APP}.acc_cash_vouchers cv ON cv.id = c.payment_voucher_id
                  WHERE c.clear_entry_id = e.id OR c.issue_entry_id = e.id OR cv.journal_entry_id = e.id)
              )) AS ref_text
         FROM ${APP}.acc_journal_lines l
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
        WHERE l.account_id = ?
          AND e.status = 'posted'
          AND e.reverses_entry_id IS NULL
          AND e.entry_date BETWEEN (?::date - ?::int) AND (?::date + ?::int)
          AND NOT EXISTS (SELECT 1 FROM ${APP}.bnk_reconciliation_matches m
                           WHERE m.journal_line_id = l.id AND m.status <> 'cancelled')
        ORDER BY e.entry_date, e.entry_number, l.line_no`,
      [bank.gl_account_id, from, marginDays, to, marginDays],
    );

    return result.rows;
  }

  private async cancel(
    trx: Knex.Transaction,
    id: string,
    reason: string,
    actor: string,
  ): Promise<void> {
    await trx('bnk_reconciliation_matches')
      .withSchema(APP)
      .where({ id })
      .update({
        status: 'cancelled',
        cancelled_by: actor,
        cancelled_at: trx.fn.now(),
        cancel_reason: reason.slice(0, 500),
      });
  }

  private async lockMatch(
    trx: Knex.Transaction,
    id: string,
  ): Promise<MatchRow> {
    const row = await trx('bnk_reconciliation_matches')
      .withSchema(APP)
      .where({ id })
      .forUpdate()
      .select<MatchRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'BNK_MATCH_NOT_FOUND',
        message: 'Reconciliation match was not found.',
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

  private async requireMatchView(id: string): Promise<MatchView> {
    const result = await this.support.db().raw<{ rows: MatchView[] }>(
      `SELECT m.id, m.statement_line_id, m.journal_line_id, m.match_method, m.confidence_score,
              m.status, m.created_at, m.confirmed_at, m.cancelled_at, m.cancel_reason,
              s.amount::text AS statement_amount, s.txn_date::text AS statement_date,
              s.reference AS statement_reference, s.bank_account_id,
              e.entry_number, (l.debit - l.credit)::text AS book_amount, e.entry_date::text AS book_date
         FROM ${APP}.bnk_reconciliation_matches m
         JOIN ${APP}.bnk_statement_lines s ON s.id = m.statement_line_id
         JOIN ${APP}.acc_journal_lines l ON l.id = m.journal_line_id
         JOIN ${APP}.acc_journal_entries e ON e.id = l.entry_id
        WHERE m.id = ?`,
      [id],
    );

    if (!result.rows[0]) {
      throw new NotFoundException({
        code: 'BNK_MATCH_NOT_FOUND',
        message: 'Reconciliation match was not found.',
      });
    }

    return result.rows[0];
  }
}
