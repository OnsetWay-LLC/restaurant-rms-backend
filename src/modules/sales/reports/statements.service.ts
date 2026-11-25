import {
  BadGatewayException,
  HttpException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { XLSX_CONTENT_TYPE } from '../../system-tools/common/send-file';
import { buildXlsx } from '../../system-tools/common/xlsx-writer';
import { SalAuditService } from '../common/sal-audit.service';
import { unprocessable } from '../common/sal-errors';
import {
  addMonths,
  dec,
  isRealDate,
  monthsBetween,
  s4,
  todayYmd,
} from '../common/sal-money';
import { SalCreditService } from '../customers/credit.service';
import { SAL_STATEMENT_MAILER } from '../gateways/sal-gateways';
import type { StatementMailer } from '../gateways/sal-gateways';
import { APP, MAX_STATEMENT_MONTHS } from '../sales.constants';

import type { SendStatementDto, StatementQueryDto } from './reports.dto';

export interface StatementLine {
  date: string;
  type: string;
  document_no: string;
  document_id: string;
  description: string;
  debit: string;
  credit: string;
  balance: string;
}

export interface Statement {
  customer: {
    id: string;
    customer_no: string;
    name: string;
    tax_registration_no: string | null;
  };
  currency_code: string;
  date_from: string;
  date_to: string;
  opening_balance: string;
  total_debit: string;
  total_credit: string;
  closing_balance: string;
  lines: StatementLine[];
}

export interface MovementRow {
  mov_date: string;
  mov_type: string;
  doc_no: string;
  doc_id: string;
  description: string;
  debit: string;
  credit: string;
}

export interface ScopeSql {
  sql: string;
  params: string[];
}

/* "AND <col> ..." for the branches the caller may see (no clause = all) */
export function scopeSql(column: string, scope: DataScope): ScopeSql {
  if (scope.all_branches) {
    if (scope.excluded_branch_ids.length === 0) return { sql: '', params: [] };

    const marks = scope.excluded_branch_ids.map(() => '?').join(',');

    return {
      sql: ` AND ${column} NOT IN (${marks})`,
      params: [...scope.excluded_branch_ids],
    };
  }

  if (scope.branch_ids.length === 0) return { sql: ' AND false', params: [] };

  const marks = scope.branch_ids.map(() => '?').join(',');

  return { sql: ` AND ${column} IN (${marks})`, params: [...scope.branch_ids] };
}

const csvCell = (value: string): string =>
  /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

/*
 * FR-SAL-003 — customer statement: every movement of the receivable of one
 * customer in one currency, with a running balance. The closing balance of a
 * statement ending today equals the outstanding amount of the credit position.
 */
@Injectable()
export class StatementsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly credit: SalCreditService,
    private readonly audit: SalAuditService,
    @Inject(SAL_STATEMENT_MAILER) private readonly mailer: StatementMailer,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async statement(
    customerId: string,
    query: StatementQueryDto,
    scope: DataScope,
  ): Promise<Statement> {
    const customer = await this.credit.requireCustomer(this.db(), customerId);
    const to = query.date_to ?? todayYmd();
    const from = query.date_from ?? addMonths(to, -3);

    this.assertRange(from, to);

    const currency = (
      query.currency_code ?? customer.default_currency_code
    ).toUpperCase();
    const movements = await this.movements(customer.id, currency, to, scope);
    let balance = new Decimal(0);
    let opening = new Decimal(0);
    let totalDebit = new Decimal(0);
    let totalCredit = new Decimal(0);
    const lines: StatementLine[] = [];

    for (const m of movements) {
      const debit = dec(m.debit);
      const credit = dec(m.credit);

      balance = balance.plus(debit).minus(credit);

      if (m.mov_date < from) {
        opening = balance;
        continue;
      }

      totalDebit = totalDebit.plus(debit);
      totalCredit = totalCredit.plus(credit);
      lines.push({
        date: m.mov_date,
        type: m.mov_type,
        document_no: m.doc_no,
        document_id: m.doc_id,
        description: m.description,
        debit: s4(debit),
        credit: s4(credit),
        balance: s4(balance),
      });
    }

    return {
      customer: {
        id: customer.id,
        customer_no: customer.customer_no,
        name: customer.legal_name_ar,
        tax_registration_no: customer.tax_registration_no,
      },
      currency_code: currency,
      date_from: from,
      date_to: to,
      opening_balance: s4(opening),
      total_debit: s4(totalDebit),
      total_credit: s4(totalCredit),
      closing_balance: s4(balance),
      lines,
    };
  }

  toCsv(statement: Statement): string {
    const rows: string[] = [
      ['Customer', statement.customer.name].map(csvCell).join(','),
      ['Customer no', statement.customer.customer_no].map(csvCell).join(','),
      ['Currency', statement.currency_code].map(csvCell).join(','),
      ['From', statement.date_from, 'To', statement.date_to]
        .map(csvCell)
        .join(','),
      ['Opening balance', statement.opening_balance].map(csvCell).join(','),
      [
        'Date',
        'Type',
        'Document',
        'Description',
        'Debit',
        'Credit',
        'Balance',
      ].join(','),
    ];

    for (const l of statement.lines) {
      rows.push(
        [
          l.date,
          l.type,
          l.document_no,
          l.description,
          l.debit,
          l.credit,
          l.balance,
        ]
          .map(csvCell)
          .join(','),
      );
    }

    rows.push(
      [
        '',
        '',
        '',
        'Totals',
        statement.total_debit,
        statement.total_credit,
        statement.closing_balance,
      ]
        .map(csvCell)
        .join(','),
    );

    /* BOM so Excel opens Arabic names correctly */
    return `\uFEFF${rows.join('\r\n')}\r\n`;
  }

  /* FR-SAL-009 / 013: the same statement as an Excel workbook (system-tools writer) */
  toXlsx(statement: Statement): Buffer {
    const money = (value: string): number => Number(value);

    return buildXlsx(
      [
        {
          name: 'Statement',
          columns: [
            { header: 'Date', type: 'date', width: 12 },
            { header: 'Type', type: 'text', width: 16 },
            { header: 'Document', type: 'text', width: 18 },
            { header: 'Description', type: 'text', width: 30 },
            { header: 'Debit', type: 'money', width: 14 },
            { header: 'Credit', type: 'money', width: 14 },
            { header: 'Balance', type: 'money', width: 14 },
          ],
          rows: [
            [
              statement.date_from,
              'opening',
              '',
              `${statement.customer.customer_no} ${statement.customer.name} (${statement.currency_code})`,
              null,
              null,
              money(statement.opening_balance),
            ],
            ...statement.lines.map((l) => [
              l.date,
              l.type,
              l.document_no,
              l.description,
              money(l.debit),
              money(l.credit),
              money(l.balance),
            ]),
            [
              statement.date_to,
              'totals',
              '',
              'Totals',
              money(statement.total_debit),
              money(statement.total_credit),
              money(statement.closing_balance),
            ],
          ],
        },
      ],
      { rtl: false },
    );
  }

  async send(
    customerId: string,
    dto: SendStatementDto,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<{ status: string; email: string; provider: string }> {
    const statement = await this.statement(customerId, dto, scope);
    const contact = dto.email
      ? null
      : await this.db()('sal_customer_contacts')
          .withSchema(APP)
          .where({ customer_id: customerId })
          .whereNotNull('email')
          .orderBy([
            { column: 'is_primary', order: 'desc' },
            { column: 'created_at', order: 'asc' },
          ])
          .select<{ id: string; email: string }[]>('id', 'email')
          .first();
    const email = dto.email ?? contact?.email;

    if (!email) {
      throw unprocessable(
        'SAL_STATEMENT_NO_EMAIL',
        'The customer has no contact with an email; send the address in the request.',
      );
    }

    const format = dto.format ?? 'csv';
    let status = 'sent';
    let error: string | null = null;
    let reasonCode = 'EMAIL_DELIVERY_FAILED';

    try {
      await this.mailer.send({
        to: email,
        customer_name: statement.customer.name,
        date_from: statement.date_from,
        date_to: statement.date_to,
        format,
        filename: `statement-${statement.customer.customer_no}-${statement.date_to}.${format}`,
        content:
          format === 'xlsx' ? this.toXlsx(statement) : this.toCsv(statement),
        content_type:
          format === 'xlsx' ? XLSX_CONTENT_TYPE : 'text/csv; charset=utf-8',
      });
    } catch (caught: unknown) {
      status = 'failed';

      const body =
        caught instanceof HttpException ? caught.getResponse() : null;
      const record =
        body !== null && typeof body === 'object'
          ? (body as Record<string, unknown>)
          : {};

      if (typeof record.code === 'string') reasonCode = record.code;

      const text =
        typeof record.message === 'string'
          ? record.message
          : caught instanceof Error
            ? caught.message
            : 'unknown error';

      /* the code is kept with the message, so the send log shows why */
      error = `${reasonCode}: ${text}`.slice(0, 500);
    }

    let sendId: string | null = null;

    await this.db().transaction(async (trx) => {
      const inserted = await trx('sal_statement_sends')
        .withSchema(APP)
        .insert({
          customer_id: customerId,
          contact_id: contact?.id ?? null,
          email,
          date_from: statement.date_from,
          date_to: statement.date_to,
          format,
          provider: this.mailer.provider,
          status,
          error,
          sent_by: user.claims.sub,
        })
        .returning<{ id: string }[]>('id');

      sendId = inserted[0]?.id ?? null;

      await this.audit.record(
        {
          customerId,
          entityType: 'sal_statement',
          eventType: 'statement_sent',
          after: {
            email,
            status,
            provider: this.mailer.provider,
            reason_code: status === 'failed' ? reasonCode : null,
          },
          actorUserId: user.claims.sub,
        },
        trx,
      );
    });

    /*
     * Z2_FIN (BREAKING): a mail that was not sent is no longer a 200 with
     * status "failed" - the call fails (the log row above is kept).
     */
    if (status === 'failed') {
      const payload = {
        code: 'SAL_STATEMENT_EMAIL_FAILED',
        reason_code: reasonCode,
        message:
          reasonCode === 'EMAIL_SERVICE_NOT_CONFIGURED'
            ? 'The e-mail service is not configured, so the statement was NOT sent.'
            : 'The statement could not be delivered by e-mail.',
        detail: error,
        email,
        provider: this.mailer.provider,
        send_id: sendId,
      };

      throw reasonCode === 'EMAIL_SERVICE_NOT_CONFIGURED'
        ? new ServiceUnavailableException(payload)
        : new BadGatewayException(payload);
    }

    return { status, email, provider: this.mailer.provider };
  }

  /* ----------------------------- internals ------------------------ */

  private assertRange(from: string, to: string): void {
    if (!isRealDate(from) || !isRealDate(to)) {
      throw unprocessable(
        'INVALID_DATE',
        'date_from and date_to must be real dates.',
      );
    }

    if (from > to) {
      throw unprocessable(
        'RPT_RANGE_INVALID',
        'date_from cannot be after date_to.',
      );
    }

    if (monthsBetween(from, to) >= MAX_STATEMENT_MONTHS) {
      throw unprocessable(
        'RPT_RANGE_TOO_LARGE',
        `A statement covers at most ${MAX_STATEMENT_MONTHS} months.`,
      );
    }
  }

  /* all movements up to `to`, oldest first (the opening needs the earlier ones) */
  private async movements(
    customerId: string,
    currency: string,
    to: string,
    scope: DataScope,
  ): Promise<MovementRow[]> {
    const params: unknown[] = [customerId, currency];
    const parts: string[] = [];
    const add = (
      sql: (scopeClause: string) => string,
      column: string,
    ): void => {
      const sc = scopeSql(column, scope);

      parts.push(sql(sc.sql));
      params.push(...sc.params);
    };
    const cid = '(SELECT cid FROM p)';
    const cur = '(SELECT cur FROM p)';

    add(
      (sc) => `
      SELECT i.invoice_date AS mov_date, 'invoice' AS mov_type, i.invoice_no AS doc_no, CAST(i.id AS text) AS doc_id,
             'Invoice' AS description, i.total_amount AS debit, CAST(0 AS numeric) AS credit,
             i.posted_at AS ts, 1 AS ord
        FROM ${APP}.sal_invoices i
       WHERE i.customer_id = ${cid} AND i.currency_code = ${cur}
         AND i.posted_at IS NOT NULL AND i.status IN ('posted','reversed')${sc}`,
      'i.branch_id',
    );
    add(
      (sc) => `
      SELECT CAST(i.voided_at AS date), 'invoice_void', i.invoice_no, CAST(i.id AS text),
             'Invoice voided', CAST(0 AS numeric), i.total_amount, i.voided_at, 2
        FROM ${APP}.sal_invoices i
       WHERE i.customer_id = ${cid} AND i.currency_code = ${cur}
         AND i.status = 'reversed' AND i.voided_at IS NOT NULL${sc}`,
      'i.branch_id',
    );
    add(
      (sc) => `
      SELECT n.credit_date, 'credit_note', n.credit_note_no, CAST(n.id AS text),
             'Credit note', CAST(0 AS numeric), n.total_amount, n.posted_at, 3
        FROM ${APP}.sal_credit_notes n
       WHERE n.customer_id = ${cid} AND n.currency_code = ${cur} AND n.status = 'posted'${sc}`,
      'n.branch_id',
    );
    add(
      (sc) => `
      SELECT r.voucher_date, 'receipt', r.voucher_no, CAST(r.id AS text),
             'Receipt', CAST(0 AS numeric), r.amount, r.posted_at, 4
        FROM ${APP}.sal_receipt_vouchers r
        JOIN ${APP}.sal_voucher_types t ON t.id = r.voucher_type_id
       WHERE r.customer_id = ${cid} AND r.currency_code = ${cur} AND r.is_reversal = false
         AND r.posted_at IS NOT NULL AND t.counter_mapping_key = 'accounts_receivable'${sc}`,
      'r.branch_id',
    );
    add(
      (sc) => `
      SELECT r.voucher_date, 'receipt_reversal', r.voucher_no, CAST(r.id AS text),
             'Receipt voided', r.amount, CAST(0 AS numeric), r.posted_at, 5
        FROM ${APP}.sal_receipt_vouchers r
        JOIN ${APP}.sal_voucher_types t ON t.id = r.voucher_type_id
       WHERE r.customer_id = ${cid} AND r.currency_code = ${cur} AND r.is_reversal = true
         AND t.counter_mapping_key = 'accounts_receivable'${sc}`,
      'r.branch_id',
    );
    add(
      (sc) => `
      SELECT CAST(e.created_at AS date), 'cheque_bounce', r.voucher_no, CAST(r.id AS text),
             'Cheque bounced', r.amount, CAST(0 AS numeric), e.created_at, 6
        FROM ${APP}.sal_cheque_events e
        JOIN ${APP}.sal_receipt_vouchers r ON r.id = e.receipt_voucher_id
        JOIN ${APP}.sal_voucher_types t ON t.id = r.voucher_type_id
       WHERE e.to_status = 'bounced' AND r.customer_id = ${cid} AND r.currency_code = ${cur}
         AND t.counter_mapping_key = 'accounts_receivable'${sc}`,
      'r.branch_id',
    );
    add(
      (sc) => `
      SELECT p.voucher_date, 'payment', p.voucher_no, CAST(p.id AS text),
             'Payment to customer', p.amount, CAST(0 AS numeric), p.posted_at, 7
        FROM ${APP}.sal_payment_vouchers p
        JOIN ${APP}.sal_voucher_types t ON t.id = p.voucher_type_id
       WHERE p.customer_id = ${cid} AND p.currency_code = ${cur} AND p.is_reversal = false
         AND p.posted_at IS NOT NULL AND t.counter_mapping_key = 'accounts_receivable'${sc}`,
      'p.branch_id',
    );
    add(
      (sc) => `
      SELECT p.voucher_date, 'payment_reversal', p.voucher_no, CAST(p.id AS text),
             'Payment voided', CAST(0 AS numeric), p.amount, p.posted_at, 8
        FROM ${APP}.sal_payment_vouchers p
        JOIN ${APP}.sal_voucher_types t ON t.id = p.voucher_type_id
       WHERE p.customer_id = ${cid} AND p.currency_code = ${cur} AND p.is_reversal = true
         AND t.counter_mapping_key = 'accounts_receivable'${sc}`,
      'p.branch_id',
    );
    add(
      (sc) => `
      SELECT CAST(i.written_off_at AS date), 'write_off', i.invoice_no, CAST(i.id AS text),
             'Written off', CAST(0 AS numeric), i.written_off_amount, i.written_off_at, 9
        FROM ${APP}.sal_invoices i
       WHERE i.customer_id = ${cid} AND i.currency_code = ${cur}
         AND i.written_off_amount > 0 AND i.written_off_at IS NOT NULL${sc}`,
      'i.branch_id',
    );

    const result = await this.db().raw<{
      rows: (MovementRow & { ts: Date; ord: number })[];
    }>(
      `
      WITH p AS (SELECT CAST(? AS uuid) AS cid, CAST(? AS varchar) AS cur)
      SELECT CAST(mov_date AS text) AS mov_date, mov_type, doc_no, doc_id, description,
             CAST(debit AS text) AS debit, CAST(credit AS text) AS credit
        FROM (${parts.join('\n UNION ALL ')}) m
       WHERE m.mov_date <= CAST(? AS date)
       ORDER BY m.mov_date ASC, m.ts ASC, m.ord ASC, m.doc_no ASC
      `,
      [...params, to] as Knex.RawBinding[],
    );

    return result.rows;
  }
}
