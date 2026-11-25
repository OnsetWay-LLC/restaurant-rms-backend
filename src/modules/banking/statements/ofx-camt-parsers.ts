import Decimal from 'decimal.js';

import type { ParsedStatement, ParsedStatementLine } from './statement-parsers';
import { StatementParseError } from './statement-parsers';

/*
 * N8_MISC / FR-BNK-005 - OFX (SGML 1.x and XML 2.x) and CAMT.053
 * (ISO 20022 BankToCustomerStatement) parsers. Pure functions, same
 * output shape as the CSV / MT940 parsers: amounts are signed strings
 * with 4 decimals, money IN positive, money OUT negative.
 */
const DECIMALS = 4;

function money(value: Decimal): string {
  return value
    .toDecimalPlaces(DECIMALS, Decimal.ROUND_HALF_UP)
    .toFixed(DECIMALS);
}

function toDecimal(raw: string): Decimal | null {
  let text = raw.trim().replace(/\s+/g, '');

  if (text === '') return null;

  if (text.includes(',') && !text.includes('.')) text = text.replace(',', '.');
  else text = text.replace(/,/g, '');

  try {
    const value = new Decimal(text);

    return value.isFinite() ? value : null;
  } catch {
    return null;
  }
}

function isoDate(year: string, month: string, day: string): string | null {
  const iso = `${year}-${month}-${day}`;
  const date = new Date(`${iso}T00:00:00Z`);

  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== iso)
    return null;

  return iso;
}

/* ------------------------------- OFX ------------------------------ */

function ofxTag(block: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([^<\\r\\n]*)`, 'i').exec(block);

  if (!match) return null;

  const value = match[1].trim();

  return value === '' ? null : value;
}

/* 20261101120000[0:GMT] -> 2026-11-01 */
function ofxDate(raw: string | null): string | null {
  if (!raw) return null;

  const match = /^(\d{4})(\d{2})(\d{2})/.exec(raw.trim());

  return match ? isoDate(match[1], match[2], match[3]) : null;
}

export function parseOfx(content: string): ParsedStatement {
  const text = content.replace(/^\uFEFF/, '');

  if (!/<OFX>/i.test(text) || !/<STMTTRN>/i.test(text)) {
    throw new StatementParseError(
      'OFX: the file has no <STMTTRN> transactions.',
    );
  }

  const warnings: string[] = [];
  const lines: ParsedStatementLine[] = [];
  const blocks =
    text.match(
      /<STMTTRN>[\s\S]*?(?=<\/STMTTRN>|<STMTTRN>|<\/BANKTRANLIST>|<\/CCSTMTTRNRS>|$)/gi,
    ) ?? [];
  let lineNo = 0;

  for (const block of blocks) {
    lineNo += 1;

    const amount = toDecimal(ofxTag(block, 'TRNAMT') ?? '');
    const posted = ofxDate(ofxTag(block, 'DTPOSTED'));

    if (amount === null || posted === null) {
      throw new StatementParseError(
        `OFX: transaction ${lineNo} has an invalid TRNAMT or DTPOSTED.`,
      );
    }

    const name = ofxTag(block, 'NAME');
    const memo = ofxTag(block, 'MEMO');
    const description = [name, memo]
      .filter((part): part is string => part !== null)
      .join(' - ');

    lines.push({
      line_no: lineNo,
      txn_date: posted,
      value_date: ofxDate(ofxTag(block, 'DTUSER')),
      description: description === '' ? null : description.slice(0, 500),
      reference:
        (
          ofxTag(block, 'CHECKNUM') ??
          ofxTag(block, 'REFNUM') ??
          ofxTag(block, 'FITID')
        )?.slice(0, 100) ?? null,
      amount: money(amount),
      running_balance: null,
    });
  }

  const ledger = /<LEDGERBAL>[\s\S]*?(?=<\/LEDGERBAL>|<AVAILBAL>|$)/i.exec(
    text,
  );
  const closing = ledger ? toDecimal(ofxTag(ledger[0], 'BALAMT') ?? '') : null;

  warnings.push(
    'OFX files carry no opening balance, running balances were not calculated.',
  );

  return {
    format: 'ofx',
    currency: ofxTag(text, 'CURDEF')?.toUpperCase() ?? null,
    opening_balance: null,
    closing_balance: closing ? money(closing) : null,
    lines,
    warnings,
  };
}

/* ------------------------------ CAMT.053 -------------------------- */

function stripPrefixes(xml: string): string {
  return xml.replace(/<(\/?)[A-Za-z0-9_]+:/g, '<$1');
}

function blocksOf(xml: string, tag: string): string[] {
  const found: string[] = [];
  const pattern = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g');
  let match = pattern.exec(xml);

  while (match) {
    found.push(match[1]);
    match = pattern.exec(xml);
  }

  return found;
}

function firstText(xml: string, tag: string): string | null {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`).exec(xml);

  if (!match) return null;

  const value = match[1].trim();

  return value === '' ? null : value;
}

function camtDate(block: string | null): string | null {
  if (!block) return null;

  const match = /(\d{4})-(\d{2})-(\d{2})/.exec(block);

  return match ? isoDate(match[1], match[2], match[3]) : null;
}

function signedAmount(block: string): Decimal | null {
  const value = toDecimal(firstText(block, 'Amt') ?? '');

  if (value === null) return null;

  return firstText(block, 'CdtDbtInd') === 'DBIT'
    ? value.abs().neg()
    : value.abs();
}

export function parseCamt053(content: string): ParsedStatement {
  const xml = stripPrefixes(content.replace(/^\uFEFF/, ''));

  if (!/<Stmt(\s|>)/.test(xml)) {
    throw new StatementParseError('CAMT.053: the file has no <Stmt> element.');
  }

  const warnings: string[] = [];
  const lines: ParsedStatementLine[] = [];
  let opening: Decimal | null = null;
  let closing: Decimal | null = null;
  let currency: string | null = null;
  let lineNo = 0;

  for (const stmt of blocksOf(xml, 'Stmt')) {
    for (const bal of blocksOf(stmt, 'Bal')) {
      const code = firstText(bal, 'Cd');
      const amount = signedAmount(bal);

      if (amount === null) continue;

      if ((code === 'OPBD' || code === 'PRCD') && opening === null)
        opening = amount;
      if (code === 'CLBD') closing = amount;

      const ccy = /<Amt\s+Ccy="([A-Za-z]{3})"/.exec(bal);

      if (ccy && currency === null) currency = ccy[1].toUpperCase();
    }

    for (const entry of blocksOf(stmt, 'Ntry')) {
      lineNo += 1;

      let amount = signedAmount(entry);
      const booked = camtDate(
        firstText(entry, 'BookgDt') ?? blocksOf(entry, 'BookgDt')[0] ?? null,
      );

      if (amount === null || booked === null) {
        throw new StatementParseError(
          `CAMT.053: entry ${lineNo} has an invalid Amt or BookgDt.`,
        );
      }

      if (firstText(entry, 'RvslInd') === 'true') amount = amount.neg();

      const remittance = blocksOf(entry, 'Ustrd').join(' ');
      const info = firstText(entry, 'AddtlNtryInf');
      const description = [info, remittance === '' ? null : remittance]
        .filter((part): part is string => part !== null && part !== '')
        .join(' - ');
      const reference =
        firstText(entry, 'EndToEndId') &&
        firstText(entry, 'EndToEndId') !== 'NOTPROVIDED'
          ? firstText(entry, 'EndToEndId')
          : (firstText(entry, 'AcctSvcrRef') ?? firstText(entry, 'NtryRef'));

      lines.push({
        line_no: lineNo,
        txn_date: booked,
        value_date: camtDate(blocksOf(entry, 'ValDt')[0] ?? null),
        description: description === '' ? null : description.slice(0, 500),
        reference: reference ? reference.slice(0, 100) : null,
        amount: money(amount),
        running_balance: null,
      });
    }
  }

  if (lines.length === 0) {
    throw new StatementParseError(
      'CAMT.053: the statement has no <Ntry> entries.',
    );
  }

  if (opening !== null && closing !== null) {
    const expected = lines.reduce(
      (sum, line) => sum.plus(line.amount),
      opening,
    );

    if (!expected.eq(closing)) {
      warnings.push(
        `The closing balance ${money(closing)} does not equal the opening balance plus the movements (${money(expected)}).`,
      );
    }
  }

  return {
    format: 'camt',
    currency,
    opening_balance: opening ? money(opening) : null,
    closing_balance: closing ? money(closing) : null,
    lines,
    warnings,
  };
}

export function detectXmlOrOfx(
  fileName: string,
  content: string,
): 'ofx' | 'camt' | null {
  const head = content
    .replace(/^\uFEFF/, '')
    .trimStart()
    .slice(0, 1500);

  if (
    /<OFX>/i.test(head) ||
    /OFXHEADER:/i.test(head) ||
    /\.(ofx|qfx)$/i.test(fileName)
  )
    return 'ofx';
  if (
    /BkToCstmrStmt/.test(head) ||
    /camt\.053/i.test(head) ||
    /\.xml$/i.test(fileName)
  )
    return 'camt';

  return null;
}
