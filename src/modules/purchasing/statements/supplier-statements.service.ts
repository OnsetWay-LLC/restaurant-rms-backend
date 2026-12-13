import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { isValidDate } from '../../accounting/fiscal/fiscal-calendar';
import { MONEY_DP } from '../common/purchasing.constants';

import type {
  ImportStatementDto,
  ListStatementsQueryDto,
  ReviewStatementLineDto,
} from './dto/statement.dto';
import { matchStatementLine } from './statement-matching';
import type { MatchCandidate, StatementKind } from './statement-matching';

const APP = 'app';

export interface StatementRow {
  id: string;
  supplier_id: string;
  statement_date: string;
  period_from: string | null;
  period_to: string | null;
  closing_balance: string;
  book_balance: string | null;
  status: 'imported' | 'matched' | 'closed';
  notes: string | null;
  created_at: Date;
  created_by: string | null;
}

export interface LineRow {
  id: string;
  statement_id: string;
  line_no: number;
  line_date: string | null;
  reference: string | null;
  description: string | null;
  kind: StatementKind;
  amount: string;
  match_status: 'matched' | 'pending_review' | 'unmatched';
  matched_invoice_id: string | null;
  matched_payment_id: string | null;
  matched_return_id: string | null;
  matched_debit_note_id: string | null;
  diff_reason: string | null;
  diff_code: string | null;
  note: string | null;
  matched_by: string | null;
}

/*
 * FR-PUR-015 / BR-PUR-14 — an external supplier statement is stored and
 * matched against the system's invoices, payments and debit notes.
 * (The system-generated statement is the supplier ledger in
 * accounting/parties.)
 */
@Injectable()
export class SupplierStatementsService {
  constructor(private readonly db: DatabaseService) {}

  private get knex(): Knex {
    return this.db.getConnection();
  }

  async list(query: ListStatementsQueryDto) {
    const page = query.page && query.page > 0 ? query.page : 1;
    const limit =
      query.limit && query.limit > 0 ? Math.min(query.limit, 200) : 50;
    const base = this.knex
      .from(`${APP}.pur_supplier_statements as st`)
      .join(`${APP}.pur_suppliers as s`, 's.id', 'st.supplier_id');

    if (query.supplier_id) {
      base.where('st.supplier_id', query.supplier_id);
    }

    if (query.status) {
      base.where('st.status', query.status);
    }

    const totalRow = await base
      .clone()
      .count<{ total: string }[]>({ total: 'st.id' })
      .first();
    const items = await base
      .clone()
      .select(
        'st.*',
        's.code as supplier_code',
        's.name as supplier_name',
        this.knex.raw(
          `(SELECT count(*)::int FROM ${APP}.pur_supplier_statement_lines l WHERE l.statement_id = st.id AND l.match_status <> 'matched') AS open_lines`,
        ),
      )
      .orderBy('st.statement_date', 'desc')
      .orderBy('st.created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);

    return { items, total: Number(totalRow?.total ?? 0), page, limit };
  }

  /* header + matched list + discrepancy list + system docs missing from the statement */
  async get(id: string) {
    const statement = await this.requireStatement(id);
    const lines = await this.knex<LineRow>('pur_supplier_statement_lines')
      .withSchema(APP)
      .where({ statement_id: id })
      .orderBy('line_no', 'asc');
    const matched = lines.filter((l) => l.match_status === 'matched');
    const discrepancies = lines.filter((l) => l.match_status !== 'matched');
    const missing = await this.missingFromStatement(statement, lines);
    const difference = statement.book_balance
      ? new Decimal(statement.closing_balance).minus(statement.book_balance)
      : null;

    return {
      ...statement,
      difference: difference ? difference.toFixed(MONEY_DP) : null,
      summary: {
        total_lines: lines.length,
        matched: matched.length,
        pending_review: lines.filter((l) => l.match_status === 'pending_review')
          .length,
        unmatched: lines.filter((l) => l.match_status === 'unmatched').length,
      },
      matched,
      discrepancies,
      missing_from_statement: missing,
    };
  }

  async import(dto: ImportStatementDto, actorUserId: string) {
    for (const [name, value] of [
      ['statement_date', dto.statement_date],
      ['period_from', dto.period_from],
      ['period_to', dto.period_to],
    ] as const) {
      if (value !== undefined && !isValidDate(value)) {
        throw new UnprocessableEntityException({
          code: 'INVALID_DATE',
          message: `${name} must be a real date.`,
        });
      }
    }

    if (dto.period_from && dto.period_to && dto.period_from > dto.period_to) {
      throw new UnprocessableEntityException({
        code: 'INVALID_PERIOD',
        message: 'period_from must not be after period_to.',
      });
    }

    const supplier = await this.knex('pur_suppliers')
      .withSchema(APP)
      .select('id')
      .where({ id: dto.supplier_id })
      .first<{ id: string } | undefined>();

    if (!supplier) {
      throw new NotFoundException({
        code: 'SUPPLIER_NOT_FOUND',
        message: 'Supplier was not found.',
      });
    }

    const id = await this.knex.transaction(async (trx) => {
      const book = await this.bookBalance(
        trx,
        dto.supplier_id,
        dto.statement_date,
      );
      const [row] = await trx('pur_supplier_statements')
        .withSchema(APP)
        .insert({
          supplier_id: dto.supplier_id,
          statement_date: dto.statement_date,
          period_from: dto.period_from ?? null,
          period_to: dto.period_to ?? null,
          closing_balance: new Decimal(dto.closing_balance).toFixed(MONEY_DP),
          book_balance: book.toFixed(MONEY_DP),
          notes: dto.notes?.trim() || null,
          created_by: actorUserId,
        })
        .returning<{ id: string }[]>('id');

      await trx('pur_supplier_statement_lines')
        .withSchema(APP)
        .insert(
          dto.lines.map((line, index) => ({
            statement_id: row.id,
            line_no: index + 1,
            line_date: line.line_date ?? null,
            reference: line.reference?.trim() || null,
            description: line.description?.trim() || null,
            kind: line.kind,
            amount: new Decimal(line.amount).toFixed(MONEY_DP),
          })),
        );
      await this.runMatch(trx, row.id);

      return row.id;
    });

    return this.get(id);
  }

  /* re-runs the automatic matching; lines already confirmed by hand are kept */
  async rematch(id: string) {
    const statement = await this.requireStatement(id);

    if (statement.status === 'closed') {
      throw new UnprocessableEntityException({
        code: 'INVALID_STATUS',
        message: 'A closed statement cannot be matched again.',
      });
    }

    await this.knex.transaction((trx) => this.runMatch(trx, id));

    return this.get(id);
  }

  async reviewLine(
    id: string,
    lineId: string,
    dto: ReviewStatementLineDto,
    actorUserId: string,
  ) {
    const statement = await this.requireStatement(id);

    if (statement.status === 'closed') {
      throw new UnprocessableEntityException({
        code: 'INVALID_STATUS',
        message: 'A closed statement cannot be changed.',
      });
    }

    const line = await this.knex<LineRow>('pur_supplier_statement_lines')
      .withSchema(APP)
      .where({ id: lineId, statement_id: id })
      .first();

    if (!line) {
      throw new NotFoundException({
        code: 'STATEMENT_LINE_NOT_FOUND',
        message: 'Statement line was not found.',
      });
    }

    await this.knex('pur_supplier_statement_lines')
      .withSchema(APP)
      .where({ id: lineId })
      .update({
        match_status: dto.match_status,
        note: dto.note?.trim() || line.note,
        matched_invoice_id: dto.invoice_id ?? line.matched_invoice_id,
        matched_payment_id: dto.payment_id ?? line.matched_payment_id,
        matched_return_id: dto.return_id ?? line.matched_return_id,
        matched_debit_note_id: dto.debit_note_id ?? line.matched_debit_note_id,
        matched_by: actorUserId,
        matched_at: new Date(),
      });
    await this.refreshStatus(this.knex, id);

    return this.get(id);
  }

  /* closing needs every open line to carry an explanation (note) */
  async close(id: string) {
    const statement = await this.requireStatement(id);

    if (statement.status === 'closed') {
      return this.get(id);
    }

    const open = await this.knex('pur_supplier_statement_lines')
      .withSchema(APP)
      .where({ statement_id: id })
      .whereNot({ match_status: 'matched' })
      .where((qb) => {
        void qb.whereNull('note').orWhere('note', '');
      })
      .count<{ total: string }[]>({ total: 'id' })
      .first();

    if (Number(open?.total ?? 0) > 0) {
      throw new UnprocessableEntityException({
        code: 'STATEMENT_HAS_OPEN_LINES',
        message:
          'Confirm each open line or add an explanation note before closing.',
        open_lines: Number(open?.total ?? 0),
      });
    }

    await this.knex('pur_supplier_statements')
      .withSchema(APP)
      .where({ id })
      .update({ status: 'closed' });

    return this.get(id);
  }

  /* ------------------------------ internals ----------------------- */

  private async requireStatement(
    id: string,
    db: Knex | Knex.Transaction = this.knex,
  ): Promise<StatementRow> {
    const row = await db<StatementRow>('pur_supplier_statements')
      .withSchema(APP)
      .where({ id })
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'STATEMENT_NOT_FOUND',
        message: 'Supplier statement was not found.',
      });
    }

    return row;
  }

  /* invoices − payments − posted debit notes up to the statement date (documents only) */
  private async bookBalance(
    db: Knex | Knex.Transaction,
    supplierId: string,
    date: string,
  ): Promise<Decimal> {
    const sum = async (sql: string, binds: unknown[]): Promise<Decimal> => {
      const res = await db.raw<{ rows: { t: string | null }[] }>(
        sql,
        binds as never,
      );

      return new Decimal(res.rows[0]?.t ?? 0);
    };
    const invoices = await sum(
      `SELECT COALESCE(SUM(total),0) AS t FROM ${APP}.pur_invoices
        WHERE supplier_id = ? AND status = 'posted' AND invoice_date <= ?`,
      [supplierId, date],
    );
    const payments = await sum(
      `SELECT COALESCE(SUM(p.amount),0) AS t FROM ${APP}.pur_invoice_payments p
         JOIN ${APP}.pur_invoices i ON i.id = p.invoice_id
        WHERE i.supplier_id = ? AND p.voided_at IS NULL AND p.created_at::date <= ?`,
      [supplierId, date],
    );
    const credits = await sum(
      `SELECT COALESCE(SUM(total),0) AS t FROM ${APP}.pur_debit_notes
        WHERE supplier_id = ? AND status = 'posted' AND note_date <= ?`,
      [supplierId, date],
    );

    return invoices.minus(payments).minus(credits);
  }

  private async candidates(
    db: Knex | Knex.Transaction,
    supplierId: string,
    from: string | null,
    to: string | null,
  ): Promise<MatchCandidate[]> {
    const lo = from ?? '1900-01-01';
    const hi = to ?? '2999-12-31';
    const rows = async <T>(sql: string, binds: unknown[]): Promise<T[]> =>
      (await db.raw<{ rows: T[] }>(sql, binds as never)).rows;
    const invoices = await rows<{
      id: string;
      invoice_number: string;
      supplier_invoice_no: string;
      total: string;
      d: string;
    }>(
      `SELECT id, invoice_number, supplier_invoice_no, total::text, invoice_date::text AS d
         FROM ${APP}.pur_invoices
        WHERE supplier_id = ? AND status = 'posted'
          AND invoice_date BETWEEN (?::date - 30) AND (?::date + 30)`,
      [supplierId, lo, hi],
    );
    const payments = await rows<{
      id: string;
      voucher_number: string | null;
      amount: string;
      d: string;
    }>(
      `SELECT p.id, cv.voucher_number, p.amount::text, p.created_at::date::text AS d
         FROM ${APP}.pur_invoice_payments p
         JOIN ${APP}.pur_invoices i ON i.id = p.invoice_id
         LEFT JOIN ${APP}.acc_cash_vouchers cv ON cv.id = p.cash_voucher_id
        WHERE i.supplier_id = ? AND p.voided_at IS NULL
          AND p.created_at::date BETWEEN (?::date - 30) AND (?::date + 30)`,
      [supplierId, lo, hi],
    );
    /*
     * P2: one payment voucher allocated to several invoices is ONE payment on
     * the supplier's statement: its candidate carries the sum of the allocations
     * (the id is that of its first allocation, so using it reserves that row).
     */
    const voucherPayments = await rows<{
      id: string;
      voucher_number: string | null;
      amount: string;
      d: string;
    }>(
      `SELECT (array_agg(p.id::text ORDER BY p.created_at, p.id))[1] AS id,
              cv.voucher_number, SUM(p.amount)::text AS amount,
              MIN(p.created_at::date)::text AS d
         FROM ${APP}.pur_invoice_payments p
         JOIN ${APP}.pur_invoices i ON i.id = p.invoice_id
         JOIN ${APP}.acc_cash_vouchers cv ON cv.id = p.cash_voucher_id
        WHERE i.supplier_id = ? AND p.voided_at IS NULL
          AND p.created_at::date BETWEEN (?::date - 30) AND (?::date + 30)
        GROUP BY p.cash_voucher_id, cv.voucher_number
       HAVING COUNT(*) > 1`,
      [supplierId, lo, hi],
    );
    const notes = await rows<{
      id: string;
      debit_note_number: string;
      return_id: string | null;
      return_number: string | null;
      total: string;
      d: string;
    }>(
      `SELECT n.id, n.debit_note_number, n.return_id, r.return_number, n.total::text,
              n.note_date::text AS d
         FROM ${APP}.pur_debit_notes n
         LEFT JOIN ${APP}.pur_returns r ON r.id = n.return_id
        WHERE n.supplier_id = ? AND n.status = 'posted'
          AND n.note_date BETWEEN (?::date - 30) AND (?::date + 30)`,
      [supplierId, lo, hi],
    );

    return [
      ...invoices.map<MatchCandidate>((r) => ({
        id: r.id,
        kind: 'invoice',
        refs: [r.supplier_invoice_no, r.invoice_number],
        amount: r.total,
        date: r.d,
        target: { invoice_id: r.id },
      })),
      /* voucher totals first: a reference hit must find the whole payment */
      ...voucherPayments.map<MatchCandidate>((r) => ({
        id: r.id,
        kind: 'payment',
        refs: r.voucher_number ? [r.voucher_number] : [],
        amount: r.amount,
        date: r.d,
        target: { payment_id: r.id },
      })),
      ...payments.map<MatchCandidate>((r) => ({
        id: r.id,
        kind: 'payment',
        refs: r.voucher_number ? [r.voucher_number] : [],
        amount: r.amount,
        date: r.d,
        target: { payment_id: r.id },
      })),
      ...notes.map<MatchCandidate>((r) => ({
        id: r.id,
        kind: 'credit',
        refs: [
          r.debit_note_number,
          ...(r.return_number ? [r.return_number] : []),
        ],
        amount: r.total,
        date: r.d,
        target: {
          debit_note_id: r.id,
          ...(r.return_id ? { return_id: r.return_id } : {}),
        },
      })),
    ];
  }

  private async runMatch(trx: Knex.Transaction, id: string): Promise<void> {
    const statement = await this.requireStatement(id, trx);
    const lines = await trx<LineRow>('pur_supplier_statement_lines')
      .withSchema(APP)
      .where({ statement_id: id })
      .orderBy('line_no', 'asc');
    const candidates = await this.candidates(
      trx,
      statement.supplier_id,
      statement.period_from,
      statement.period_to,
    );
    const used = new Set<string>();

    /* lines a person already settled keep their documents reserved */
    for (const line of lines) {
      if (line.matched_by) {
        for (const ref of [
          line.matched_invoice_id,
          line.matched_payment_id,
          line.matched_debit_note_id,
        ]) {
          if (ref) {
            used.add(ref);
          }
        }
      }
    }

    for (const line of lines) {
      if (line.matched_by) {
        continue;
      }

      const result = matchStatementLine(
        {
          line_date: line.line_date,
          reference: line.reference,
          kind: line.kind,
          amount: line.amount,
        },
        candidates,
        used,
      );
      const target = result.candidate?.target ?? {};

      if (result.match_status === 'matched' && result.candidate) {
        used.add(result.candidate.id);
      }

      await trx('pur_supplier_statement_lines')
        .withSchema(APP)
        .where({ id: line.id })
        .update({
          match_status: result.match_status,
          diff_reason: result.diff_reason,
          diff_code: result.diff_code,
          matched_invoice_id: target.invoice_id ?? null,
          matched_payment_id: target.payment_id ?? null,
          matched_return_id: target.return_id ?? null,
          matched_debit_note_id: target.debit_note_id ?? null,
          matched_by: null,
          matched_at: result.match_status === 'matched' ? new Date() : null,
        });
    }

    await this.refreshStatus(trx, id);
  }

  private async refreshStatus(
    db: Knex | Knex.Transaction,
    id: string,
  ): Promise<void> {
    const open = await db('pur_supplier_statement_lines')
      .withSchema(APP)
      .where({ statement_id: id })
      .whereNot({ match_status: 'matched' })
      .count<{ total: string }[]>({ total: 'id' })
      .first();

    await db('pur_supplier_statements')
      .withSchema(APP)
      .where({ id })
      .whereNot({ status: 'closed' })
      .update({
        status: Number(open?.total ?? 0) === 0 ? 'matched' : 'imported',
      });
  }

  /* system documents of the period that the statement does not list */
  private async missingFromStatement(
    statement: StatementRow,
    lines: LineRow[],
  ) {
    const taken = new Set(
      lines.flatMap((l) => [
        l.matched_invoice_id,
        l.matched_payment_id,
        l.matched_debit_note_id,
      ]),
    );
    const all = await this.candidates(
      this.knex,
      statement.supplier_id,
      statement.period_from,
      statement.period_to,
    );

    return all
      .filter((c) => !taken.has(c.id))
      .filter(
        (c) =>
          (!statement.period_from || (c.date ?? '') >= statement.period_from) &&
          (!statement.period_to || (c.date ?? '') <= statement.period_to),
      )
      .map((c) => ({
        kind: c.kind,
        id: c.id,
        reference: c.refs[0] ?? null,
        amount: c.amount,
        date: c.date,
        diff_code: 'NOT_ON_STATEMENT' as const,
      }));
  }
}
