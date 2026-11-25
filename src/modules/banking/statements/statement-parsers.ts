import Decimal from 'decimal.js';

/*
 * FR-BNK-005 - bank statement parsers (CSV and simple MT940). Pure
 * functions: no database, no framework. Amounts are signed strings with
 * 4 decimals: money IN to the account is positive, OUT is negative.
 */
export interface ParsedStatementLine {
  line_no: number;
  txn_date: string;
  value_date: string | null;
  description: string | null;
  reference: string | null;
  amount: string;
  running_balance: string | null;
}

export interface ParsedStatement {
  format: 'csv' | 'mt940' | 'ofx' | 'camt';
  currency: string | null;
  opening_balance: string | null;
  closing_balance: string | null;
  lines: ParsedStatementLine[];
  warnings: string[];
}

export class StatementParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StatementParseError';
  }
}

const MONEY_DECIMALS = 4;

export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;

  const date = new Date(`${value}T00:00:00Z`);

  return (
    !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

export function detectFormat(
  fileName: string,
  content: string,
): 'csv' | 'mt940' {
  const head = content.trimStart().slice(0, 400);

  if (/(^|\n):20:/.test(head) || /(^|\n):25:/.test(head)) return 'mt940';
  if (/\.(sta|mt940|swi)$/i.test(fileName)) return 'mt940';

  return 'csv';
}

/* "1,234.50" / "1.234,50" / "1234,5" / "(12.00)" / "-12.00" -> Decimal */
export function parseNumber(raw: string): Decimal | null {
  let text = raw
    .trim()
    .replace(/\s+/g, '')
    .replace(/[A-Za-z]{3}$/, '');
  let negative = false;

  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1);
  }

  if (text.startsWith('-')) {
    negative = !negative;
    text = text.slice(1);
  } else if (text.startsWith('+')) {
    text = text.slice(1);
  }

  if (text === '') return null;

  const lastDot = text.lastIndexOf('.');
  const lastComma = text.lastIndexOf(',');

  if (lastDot >= 0 && lastComma >= 0) {
    text =
      lastComma > lastDot
        ? text.replace(/\./g, '').replace(',', '.')
        : text.replace(/,/g, '');
  } else if (lastComma >= 0) {
    text = /^\d{1,3}(,\d{3})+$/.test(text)
      ? text.replace(/,/g, '')
      : text.replace(',', '.');
  }

  if (!/^\d+(\.\d+)?$/.test(text)) return null;

  const value = new Decimal(text);

  return negative ? value.neg() : value;
}

function money(value: Decimal): string {
  return value
    .toDecimalPlaces(MONEY_DECIMALS, Decimal.ROUND_HALF_UP)
    .toFixed(MONEY_DECIMALS);
}

/* YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY, YYYY/MM/DD, YYYYMMDD */
export function parseDate(raw: string): string | null {
  const text = raw.trim();
  let year = '';
  let month = '';
  let day = '';
  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(text);

  if (match) {
    [, year, month, day] = match;
  } else {
    match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/.exec(text);

    if (match) {
      [, day, month, year] = match;
    } else {
      match = /^(\d{4})(\d{2})(\d{2})$/.exec(text);

      if (!match) return null;

      [, year, month, day] = match;
    }
  }

  const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;

  return isCalendarDate(iso) ? iso : null;
}

/* ------------------------------- CSV ------------------------------ */

function splitCsv(content: string): string[][] {
  const text = content.replace(/^\uFEFF/, '');
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const counts: [string, number][] = [
    [',', firstLine.split(',').length],
    [';', firstLine.split(';').length],
    ['\t', firstLine.split('\t').length],
  ];
  const delimiter = counts.sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];

    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === delimiter) {
      row.push(cell);
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i += 1;

      row.push(cell);
      cell = '';

      if (row.some((value) => value.trim() !== '')) rows.push(row);

      row = [];
    } else {
      cell += char;
    }
  }

  row.push(cell);

  if (row.some((value) => value.trim() !== '')) rows.push(row);

  return rows;
}

const HEADER_ALIASES: Record<string, string[]> = {
  date: [
    'date',
    'txn_date',
    'transaction_date',
    'booking_date',
    'posting_date',
    'التاريخ',
  ],
  value_date: ['value_date', 'valuedate', 'value'],
  description: [
    'description',
    'details',
    'narrative',
    'memo',
    'particulars',
    'البيان',
    'الوصف',
  ],
  reference: [
    'reference',
    'ref',
    'ref_no',
    'reference_no',
    'cheque_no',
    'المرجع',
  ],
  amount: ['amount', 'amt', 'المبلغ'],
  debit: ['debit', 'withdrawal', 'withdrawals', 'dr', 'مدين'],
  credit: ['credit', 'deposit', 'deposits', 'cr', 'دائن'],
  balance: ['balance', 'running_balance', 'closing_balance', 'الرصيد'],
};

function headerKey(cell: string): string | null {
  const norm = cell
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');

  for (const [key, names] of Object.entries(HEADER_ALIASES)) {
    if (names.includes(norm)) return key;
  }

  return null;
}

export function parseCsv(content: string): ParsedStatement {
  const rows = splitCsv(content);

  if (rows.length < 2) {
    throw new StatementParseError('The CSV file has no data rows.');
  }

  const index = new Map<string, number>();

  rows[0].forEach((cell, position) => {
    const key = headerKey(cell);

    if (key && !index.has(key)) index.set(key, position);
  });

  if (!index.has('date')) {
    throw new StatementParseError('The CSV header needs a date column.');
  }

  if (!index.has('amount') && !(index.has('debit') || index.has('credit'))) {
    throw new StatementParseError(
      'The CSV header needs an amount column (or debit / credit columns).',
    );
  }

  const cellOf = (row: string[], key: string): string => {
    const position = index.get(key);

    return position === undefined ? '' : (row[position] ?? '').trim();
  };
  const lines: ParsedStatementLine[] = [];
  const warnings: string[] = [];

  rows.slice(1).forEach((row, offset) => {
    const rowNo = offset + 2;
    const date = parseDate(cellOf(row, 'date'));

    if (!date) {
      throw new StatementParseError(
        `Row ${rowNo}: the date is missing or not valid.`,
      );
    }

    let amount: Decimal | null = null;

    if (index.has('amount') && cellOf(row, 'amount') !== '') {
      amount = parseNumber(cellOf(row, 'amount'));
    } else {
      const credit = parseNumber(cellOf(row, 'credit') || '0');
      const debit = parseNumber(cellOf(row, 'debit') || '0');

      amount = credit && debit ? credit.abs().minus(debit.abs()) : null;
    }

    if (!amount) {
      throw new StatementParseError(
        `Row ${rowNo}: the amount is missing or not a number.`,
      );
    }

    if (amount.isZero()) {
      warnings.push(`Row ${rowNo}: a zero amount line was skipped.`);

      return;
    }

    const balanceText = cellOf(row, 'balance');
    const balance = balanceText === '' ? null : parseNumber(balanceText);
    const valueDate = cellOf(row, 'value_date');

    lines.push({
      line_no: lines.length + 1,
      txn_date: date,
      value_date: valueDate === '' ? null : parseDate(valueDate),
      description: cellOf(row, 'description').slice(0, 500) || null,
      reference: cellOf(row, 'reference').slice(0, 120) || null,
      amount: money(amount),
      running_balance: balance ? money(balance) : null,
    });
  });

  if (lines.length === 0) {
    throw new StatementParseError('The statement has no movement lines.');
  }

  const first = lines[0];
  const last = lines[lines.length - 1];
  const opening =
    first.running_balance === null
      ? null
      : money(new Decimal(first.running_balance).minus(first.amount));

  checkRunningBalance(lines, opening, warnings);

  return {
    format: 'csv',
    currency: null,
    opening_balance: opening,
    closing_balance: last.running_balance,
    lines,
    warnings,
  };
}

/*
 * The running balance must follow: previous balance + amount = balance.
 * A gap does not stop the import (status completed_with_warnings).
 */
export function checkRunningBalance(
  lines: ParsedStatementLine[],
  opening: string | null,
  warnings: string[],
): void {
  let previous = opening === null ? null : new Decimal(opening);

  for (const line of lines) {
    if (line.running_balance === null) {
      previous = null;
      continue;
    }

    const balance = new Decimal(line.running_balance);

    if (previous !== null && !previous.plus(line.amount).eq(balance)) {
      warnings.push(
        `Line ${line.line_no}: the running balance ${balance.toFixed(MONEY_DECIMALS)} does not follow the previous balance (expected ${previous.plus(line.amount).toFixed(MONEY_DECIMALS)}).`,
      );
    }

    previous = balance;
  }
}

/* ------------------------------ MT940 ----------------------------- */

interface Mt940Balance {
  amount: Decimal;
  currency: string;
}

function parseMt940Balance(body: string): Mt940Balance {
  const match = /^([CD])(\d{6})([A-Z]{3})([\d,]+)/.exec(body.trim());

  if (!match)
    throw new StatementParseError(
      `MT940: balance field not valid (${body.trim().slice(0, 30)}).`,
    );

  const value = parseNumber(match[4]);

  if (!value) throw new StatementParseError('MT940: balance amount not valid.');

  return { amount: match[1] === 'D' ? value.neg() : value, currency: match[3] };
}

function mt940Date(yymmdd: string): string {
  const iso = `20${yymmdd.slice(0, 2)}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;

  if (!isCalendarDate(iso))
    throw new StatementParseError(`MT940: date ${yymmdd} not valid.`);

  return iso;
}

export function parseMt940(content: string): ParsedStatement {
  const text = content.replace(/^\uFEFF/, '').replace(/\r/g, '');
  const fields: { tag: string; body: string }[] = [];
  const lines = text.split('\n');

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    const tag = /^:(\d{2}[A-Z]?):(.*)$/.exec(line);

    if (tag) {
      fields.push({ tag: tag[1], body: tag[2] });
    } else if (
      fields.length > 0 &&
      line !== '' &&
      !line.startsWith('-}') &&
      !line.startsWith('{') &&
      line !== '-'
    ) {
      fields[fields.length - 1].body += `\n${line}`;
    }
  }

  if (!fields.some((field) => field.tag === '61')) {
    throw new StatementParseError(
      'MT940: the file has no :61: transaction lines.',
    );
  }

  let opening: Mt940Balance | null = null;
  let closing: Mt940Balance | null = null;
  const result: ParsedStatementLine[] = [];
  const warnings: string[] = [];

  fields.forEach((field, position) => {
    if (field.tag === '60F' || field.tag === '60M') {
      opening ??= parseMt940Balance(field.body);
    } else if (field.tag === '62F' || field.tag === '62M') {
      closing = parseMt940Balance(field.body);
    } else if (field.tag === '61') {
      const match =
        /^(\d{6})(\d{4})?(R?[CD])[A-Z]?([\d,]+)N([A-Z0-9]{3})([^\n]*?)(?:\/\/([^\n]*))?(?:\n.*)?$/s.exec(
          field.body,
        );

      if (!match) {
        throw new StatementParseError(
          `MT940: :61: line not understood (${field.body.slice(0, 40)}).`,
        );
      }

      const value = parseNumber(match[4]);

      if (!value || value.isZero()) {
        throw new StatementParseError('MT940: :61: amount not valid.');
      }

      const valueDate = mt940Date(match[1]);
      const mark = match[3];
      const amount = mark.endsWith('D') ? value.neg() : value;
      const reference = (match[6] || match[7] || '').trim();
      let info = '';
      const next = fields[position + 1];

      if (next && next.tag === '86')
        info = next.body.replace(/\n/g, ' ').trim();

      let txnDate = valueDate;

      if (match[2]) {
        const iso = `${valueDate.slice(0, 4)}-${match[2].slice(0, 2)}-${match[2].slice(2, 4)}`;

        if (isCalendarDate(iso)) txnDate = iso;
      }

      result.push({
        line_no: result.length + 1,
        txn_date: txnDate,
        value_date: valueDate,
        description: info.slice(0, 500) || null,
        reference:
          reference === 'NONREF' ? null : reference.slice(0, 120) || null,
        amount: money(amount),
        running_balance: null,
      });
    }
  });

  const open = opening as Mt940Balance | null;
  const close = closing as Mt940Balance | null;

  if (open) {
    let running = open.amount;

    for (const line of result) {
      running = running.plus(line.amount);
      line.running_balance = money(running);
    }

    if (close && !running.eq(close.amount)) {
      warnings.push(
        `The closing balance ${money(close.amount)} does not equal the opening balance plus the movements (${money(running)}).`,
      );
    }
  } else {
    warnings.push(
      'The file has no opening balance (:60F:), running balances were not calculated.',
    );
  }

  return {
    format: 'mt940',
    currency: open?.currency ?? close?.currency ?? null,
    opening_balance: open ? money(open.amount) : null,
    closing_balance: close ? money(close.amount) : null,
    lines: result,
    warnings,
  };
}

export function parseStatement(
  format: 'csv' | 'mt940',
  content: string,
): ParsedStatement {
  return format === 'mt940' ? parseMt940(content) : parseCsv(content);
}
