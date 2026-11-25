/*
 * CSV for Excel: UTF-8 with a BOM (Arabic opens correctly), CRLF lines,
 * RFC 4180 quoting. Text that would run as a spreadsheet formula is
 * prefixed with an apostrophe (CSV injection), numbers are left alone.
 */
export type CsvValue = string | number | boolean | Date | null | undefined;

const BOM = '\uFEFF';
const NUMERIC = /^-?\d+(\.\d+)?$/;

function guardFormula(text: string): string {
  if (text.length === 0) {
    return text;
  }

  const first = text.charAt(0);

  if (
    (first === '=' || first === '+' || first === '-' || first === '@') &&
    !NUMERIC.test(text)
  ) {
    return `'${text}`;
  }

  return text;
}

export function csvCell(value: CsvValue, guard = true): string {
  if (value === null || value === undefined) {
    return '';
  }

  let text: string;

  if (value instanceof Date) {
    text = Number.isNaN(value.getTime()) ? '' : value.toISOString();
  } else if (typeof value === 'string') {
    text = guard ? guardFormula(value) : value;
  } else {
    text = String(value);
  }

  if (/[",\r\n]/.test(text) || text !== text.trim()) {
    return `"${text.replace(/"/g, '""')}"`;
  }

  return text;
}

export function csvLine(values: CsvValue[], guard = true): string {
  return values.map((value) => csvCell(value, guard)).join(',');
}

export function buildCsv(
  headers: string[],
  rows: CsvValue[][],
  options: { bom?: boolean; guard?: boolean } = {},
): Buffer {
  const guard = options.guard ?? true;
  const lines: string[] = [csvLine(headers, false)];

  for (const row of rows) {
    lines.push(csvLine(row, guard));
  }

  const text = lines.join('\r\n') + '\r\n';

  return Buffer.from((options.bom === false ? '' : BOM) + text, 'utf8');
}
