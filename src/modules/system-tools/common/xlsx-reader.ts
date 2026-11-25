import { readZip, ZipFormatError } from './zip';

/*
 * Minimal XLSX reader for imports: first sheet (or a named one), values
 * as strings. Shared strings, inline strings, booleans, numbers and
 * date-formatted numbers (returned as YYYY-MM-DD / ISO) are handled.
 * Formulas are not evaluated (the cached value is read).
 */

export interface XlsxSheetData {
  name: string;
  rows: string[][];
}

export interface XlsxReadLimits {
  maxRows?: number;
  maxColumns?: number;
}

const BUILTIN_DATE_FORMATS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47,
]);

export function unescapeXml(input: string): string {
  return input.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (_match: string, entity: string) => {
      switch (entity) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default: {
          const code = entity.startsWith('#x')
            ? parseInt(entity.slice(2), 16)
            : parseInt(entity.slice(1), 10);

          return Number.isFinite(code) && code > 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : '';
        }
      }
    },
  );
}

function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);

  return match ? unescapeXml(match[1]) : null;
}

function textOf(fragment: string): string {
  const out: string[] = [];
  const pattern = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
  let match = pattern.exec(fragment);

  while (match) {
    out.push(unescapeXml(match[1]));
    match = pattern.exec(fragment);
  }

  return out.join('');
}

function parseSharedStrings(xml: string | undefined): string[] {
  if (!xml) {
    return [];
  }

  const result: string[] = [];
  const pattern = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let match = pattern.exec(xml);

  while (match) {
    result.push(textOf(match[1]));
    match = pattern.exec(xml);
  }

  return result;
}

/* which cell style indexes are dates */
function parseDateStyles(xml: string | undefined): Set<number> {
  const dateStyles = new Set<number>();

  if (!xml) {
    return dateStyles;
  }

  const customDate = new Set<number>();
  const fmtPattern = /<numFmt\b[^>]*\/>/g;
  let fmt = fmtPattern.exec(xml);

  while (fmt) {
    const id = Number(attribute(fmt[0], 'numFmtId'));
    const code = (attribute(fmt[0], 'formatCode') ?? '')
      .replace(/"[^"]*"/g, '')
      .replace(/\\./g, '');

    if (/[ymdhs]/i.test(code) && !/^\s*[#0]/.test(code)) {
      customDate.add(id);
    }

    fmt = fmtPattern.exec(xml);
  }

  const cellXfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml);

  if (cellXfs) {
    const xfPattern = /<xf\b[^>]*?(?:\/>|>)/g;
    let xf = xfPattern.exec(cellXfs[1]);
    let index = 0;

    while (xf) {
      const id = Number(attribute(xf[0], 'numFmtId') ?? '0');

      if (BUILTIN_DATE_FORMATS.has(id) || customDate.has(id)) {
        dateStyles.add(index);
      }

      index += 1;
      xf = xfPattern.exec(cellXfs[1]);
    }
  }

  return dateStyles;
}

function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref.toUpperCase());

  if (!letters) {
    return -1;
  }

  let n = 0;

  for (const ch of letters[0]) {
    n = n * 26 + (ch.charCodeAt(0) - 64);
  }

  return n - 1;
}

function serialToIso(serial: number): string {
  const ms = Math.round((serial - 25569) * 86400000);
  const date = new Date(ms);

  if (Number.isNaN(date.getTime())) {
    return String(serial);
  }

  return Number.isInteger(serial)
    ? date.toISOString().slice(0, 10)
    : date.toISOString();
}

function numberText(raw: string): string {
  const parsed = Number(raw);

  if (!Number.isFinite(parsed)) {
    return raw;
  }

  /* 0.1 + 0.2 style noise: 12 significant digits are enough for a sheet */
  return String(Number(parsed.toPrecision(12)));
}

function parseSheet(
  xml: string,
  shared: string[],
  dateStyles: Set<number>,
  limits: Required<XlsxReadLimits>,
): string[][] {
  const rows: string[][] = [];
  const rowPattern = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  let row = rowPattern.exec(xml);

  while (row) {
    const body = row[2] ?? '';
    const declared = Number(attribute(row[1], 'r') ?? '0');
    const cells: string[] = [];
    const cellPattern = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cell = cellPattern.exec(body);
    let next = 0;

    while (cell) {
      const ref = attribute(cell[1], 'r');
      const index = ref ? columnIndex(ref) : next;
      const type = attribute(cell[1], 't');
      const style = Number(attribute(cell[1], 's') ?? '0');
      const inner = cell[2] ?? '';
      let value = '';

      if (index >= limits.maxColumns) {
        throw new ZipFormatError('The sheet has too many columns.');
      }

      if (type === 'inlineStr') {
        value = textOf(inner);
      } else {
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
        const raw = v ? unescapeXml(v[1]) : '';

        if (type === 's') {
          value = shared[Number(raw)] ?? '';
        } else if (type === 'b') {
          value = raw === '1' ? 'true' : 'false';
        } else if (type === 'str' || type === 'e') {
          value = raw;
        } else if (raw !== '') {
          value =
            dateStyles.has(style) && Number.isFinite(Number(raw))
              ? serialToIso(Number(raw))
              : numberText(raw);
        }
      }

      while (cells.length < index) {
        cells.push('');
      }

      cells[index] = value;
      next = index + 1;
      cell = cellPattern.exec(body);
    }

    const target = declared > 0 ? declared - 1 : rows.length;

    if (target >= limits.maxRows) {
      throw new ZipFormatError('The sheet has too many rows.');
    }

    while (rows.length < target) {
      rows.push([]);
    }

    rows[target] = cells;
    row = rowPattern.exec(xml);
  }

  /* drop trailing empty rows */
  while (
    rows.length > 0 &&
    rows[rows.length - 1].every((c) => c.trim() === '')
  ) {
    rows.pop();
  }

  return rows;
}

export function readXlsx(
  buffer: Buffer,
  sheetName?: string,
  limits: XlsxReadLimits = {},
): XlsxSheetData {
  const files = readZip(buffer);
  const text = (name: string): string | undefined =>
    files.get(name)?.toString('utf8');
  const workbook = text('xl/workbook.xml');

  if (!workbook) {
    throw new ZipFormatError(
      'This is not an XLSX workbook (xl/workbook.xml is missing).',
    );
  }

  const relationships = text('xl/_rels/workbook.xml.rels') ?? '';
  const targets = new Map<string, string>();
  const relPattern = /<Relationship\b[^>]*\/?>/g;
  let rel = relPattern.exec(relationships);

  while (rel) {
    const id = attribute(rel[0], 'Id');
    const target = attribute(rel[0], 'Target');

    if (id && target) {
      targets.set(
        id,
        target.startsWith('/') ? target.slice(1) : `xl/${target}`,
      );
    }

    rel = relPattern.exec(relationships);
  }

  const sheets: { name: string; path: string }[] = [];
  const sheetPattern = /<sheet\b[^>]*\/?>/g;
  let sheet = sheetPattern.exec(workbook);

  while (sheet) {
    const name = attribute(sheet[0], 'name') ?? 'Sheet';
    const rid = attribute(sheet[0], 'r:id') ?? attribute(sheet[0], 'id');
    const path = rid ? targets.get(rid) : undefined;

    if (path) {
      sheets.push({ name, path });
    }

    sheet = sheetPattern.exec(workbook);
  }

  const chosen = sheetName
    ? sheets.find((s) => s.name.toLowerCase() === sheetName.toLowerCase())
    : sheets[0];

  if (!chosen) {
    throw new ZipFormatError('The workbook has no matching sheet.');
  }

  const sheetXml = text(chosen.path);

  if (sheetXml === undefined) {
    throw new ZipFormatError('The sheet content is missing.');
  }

  const rows = parseSheet(
    sheetXml,
    parseSharedStrings(text('xl/sharedStrings.xml')),
    parseDateStyles(text('xl/styles.xml')),
    {
      maxRows: limits.maxRows ?? 20000,
      maxColumns: limits.maxColumns ?? 200,
    },
  );

  return { name: chosen.name, rows };
}
