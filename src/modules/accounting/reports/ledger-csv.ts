/*
 * CSV for the ledger exports. UTF-8 with a BOM so Excel shows Arabic,
 * CRLF line ends, every text field quoted. A text that starts with
 * = + - @ is prefixed with ' so a spreadsheet never runs it as a formula.
 */
const BOM = '﻿';
const FORMULA_START = /^[=+\-@\t\r]/;

export function csvText(value: string | null | undefined): string {
  const text = value ?? '';
  const safe = FORMULA_START.test(text) ? `'${text}` : text;

  return `"${safe.replace(/"/g, '""')}"`;
}

export function toCsv(
  headers: string[],
  rows: Array<Array<string | number | null | undefined>>,
): string {
  /* numbers (amounts) are written as they are, texts are quoted */
  const cell = (value: string | number | null | undefined): string =>
    typeof value === 'number' ? String(value) : csvText(value);

  return (
    BOM +
    [headers, ...rows]
      .map((row) => row.map((value) => cell(value)).join(','))
      .join('\r\n') +
    '\r\n'
  );
}

/* amounts come as exact decimal strings: keep them unquoted so Excel reads numbers */
export function csvAmount(value: string | null | undefined): number | string {
  if (value === null || value === undefined || value === '') return '';

  return Number(value);
}
