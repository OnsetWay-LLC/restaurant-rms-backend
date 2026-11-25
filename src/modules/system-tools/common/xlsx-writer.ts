import { createZip } from './zip';

/*
 * Minimal XLSX writer (SpreadsheetML, strings inline, no shared strings).
 * Parts: [Content_Types].xml, _rels/.rels, xl/workbook.xml,
 * xl/_rels/workbook.xml.rels, xl/styles.xml, xl/worksheets/sheetN.xml.
 */

export type XlsxCellValue = string | number | boolean | Date | null | undefined;

export type XlsxColumnType =
  'text' | 'integer' | 'number' | 'money' | 'percent' | 'date' | 'datetime';

export interface XlsxColumn {
  header: string;
  type?: XlsxColumnType;
  /* characters; computed from the header and the first rows when missing */
  width?: number;
}

export interface XlsxSheet {
  name: string;
  columns: XlsxColumn[];
  rows: XlsxCellValue[][];
  /* freeze the header row (default true) */
  freezeHeader?: boolean;
  /* header filter buttons (default true) */
  autoFilter?: boolean;
}

export interface XlsxOptions {
  /* right-to-left sheets (Arabic) */
  rtl?: boolean;
  /* minutes added to Date values before they are written (Jordan = 180) */
  tzOffsetMinutes?: number;
  /* X3: printed at the bottom of EVERY page (Excel print footer), one entry per line */
  printFooterLines?: string[];
  /* page orientation for printing (default portrait) */
  printLandscape?: boolean;
}

const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/* cellXfs index in styles.xml */
const STYLE = {
  text: 0,
  header: 1,
  money: 2,
  number: 3,
  integer: 4,
  date: 5,
  datetime: 6,
  percent: 7,
} as const;

const MAX_CELL_CHARS = 32000;

function isXmlSafe(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    code >= 0x10000
  );
}

export function escapeXml(input: string): string {
  let out = '';

  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0;

    if (!isXmlSafe(code)) {
      continue;
    }

    switch (ch) {
      case '&':
        out += '&amp;';
        break;
      case '<':
        out += '&lt;';
        break;
      case '>':
        out += '&gt;';
        break;
      case '"':
        out += '&quot;';
        break;
      default:
        out += ch;
    }
  }

  return out;
}

export function columnLetter(index: number): string {
  let n = index + 1;
  let out = '';

  while (n > 0) {
    const rest = (n - 1) % 26;
    out = String.fromCharCode(65 + rest) + out;
    n = Math.floor((n - 1) / 26);
  }

  return out;
}

const SHEET_NAME_FORBIDDEN = new Set(['[', ']', ':', '*', '?', '/', '\\']);

export function safeSheetName(name: string, used: Set<string>): string {
  let cleaned = '';

  for (const ch of name) {
    cleaned += SHEET_NAME_FORBIDDEN.has(ch) ? ' ' : ch;
  }

  cleaned =
    cleaned
      .trim()
      .replace(/^'+|'+$/g, '')
      .slice(0, 31) || 'Sheet';

  let candidate = cleaned;
  let counter = 2;

  while (used.has(candidate.toLowerCase())) {
    const suffix = ` (${counter})`;
    candidate = cleaned.slice(0, 31 - suffix.length) + suffix;
    counter += 1;
  }

  used.add(candidate.toLowerCase());

  return candidate;
}

/* Excel serial date (1900 system) from UTC milliseconds */
function serialFromMs(ms: number): number {
  return ms / 86400000 + 25569;
}

function parseDateLike(
  value: string | Date | number,
  offsetMinutes: number,
  dateOnly: boolean,
): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();

    return Number.isNaN(ms)
      ? null
      : serialFromMs(ms + (dateOnly ? 0 : offsetMinutes * 60000));
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  const text = value.trim();
  const plain = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);

  if (plain) {
    return serialFromMs(
      Date.UTC(Number(plain[1]), Number(plain[2]) - 1, Number(plain[3])),
    );
  }

  const parsed = Date.parse(text);

  if (Number.isNaN(parsed) || !/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    return null;
  }

  return serialFromMs(parsed + (dateOnly ? 0 : offsetMinutes * 60000));
}

function styleFor(type: XlsxColumnType | undefined): number {
  switch (type) {
    case 'money':
      return STYLE.money;
    case 'number':
      return STYLE.number;
    case 'integer':
      return STYLE.integer;
    case 'percent':
      return STYLE.percent;
    case 'date':
      return STYLE.date;
    case 'datetime':
      return STYLE.datetime;
    default:
      return STYLE.text;
  }
}

function inlineString(ref: string, style: number, text: string): string {
  const safe = escapeXml(
    text.length > MAX_CELL_CHARS ? text.slice(0, MAX_CELL_CHARS) : text,
  );
  const s = style === 0 ? '' : ` s="${style}"`;

  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${safe}</t></is></c>`;
}

function cellXml(
  ref: string,
  value: XlsxCellValue,
  type: XlsxColumnType | undefined,
  offsetMinutes: number,
): string {
  if (value === null || value === undefined || value === '') {
    return '';
  }

  if (typeof value === 'boolean') {
    return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`;
  }

  const style = styleFor(type);

  if (type === 'date' || type === 'datetime') {
    const serial = parseDateLike(value, offsetMinutes, type === 'date');

    if (serial !== null) {
      return `<c r="${ref}" s="${style}"><v>${serial}</v></c>`;
    }

    return inlineString(
      ref,
      0,
      value instanceof Date ? value.toISOString() : String(value),
    );
  }

  if (value instanceof Date) {
    const serial = parseDateLike(value, offsetMinutes, false);

    return serial === null
      ? ''
      : `<c r="${ref}" s="${STYLE.datetime}"><v>${serial}</v></c>`;
  }

  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? `<c r="${ref}" s="${style}"><v>${value}</v></c>`
      : '';
  }

  const numeric =
    type === 'money' ||
    type === 'number' ||
    type === 'integer' ||
    type === 'percent';

  if (numeric) {
    const trimmed = value.trim();
    const parsed = Number(trimmed);

    if (trimmed !== '' && Number.isFinite(parsed)) {
      return `<c r="${ref}" s="${style}"><v>${parsed}</v></c>`;
    }
  }

  return inlineString(ref, 0, value);
}

function guessWidth(sheet: XlsxSheet, index: number): number {
  const column = sheet.columns[index];

  if (column.width !== undefined) {
    return column.width;
  }

  let longest = column.header.length + 2;
  const limit = Math.min(sheet.rows.length, 200);

  for (let r = 0; r < limit; r += 1) {
    const value = sheet.rows[r][index];

    if (value === null || value === undefined) {
      continue;
    }

    const length = value instanceof Date ? 19 : String(value).length;

    if (length > longest) {
      longest = length;
    }
  }

  return Math.min(60, Math.max(10, longest + 2));
}

function sheetXml(sheet: XlsxSheet, options: XlsxOptions): string {
  const offset = options.tzOffsetMinutes ?? 0;
  const colCount = Math.max(1, sheet.columns.length);
  const rowCount = sheet.rows.length + 1;
  const lastRef = `${columnLetter(colCount - 1)}${rowCount}`;
  const freeze = sheet.freezeHeader !== false;
  const filter = sheet.autoFilter !== false && sheet.columns.length > 0;

  const parts: string[] = [
    XML_HEAD,
    `<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">`,
    `<dimension ref="A1:${lastRef}"/>`,
  ];

  const rtl = options.rtl ? ' rightToLeft="1"' : '';

  if (freeze) {
    parts.push(
      `<sheetViews><sheetView${rtl} workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>`,
    );
  } else {
    parts.push(
      `<sheetViews><sheetView${rtl} workbookViewId="0"/></sheetViews>`,
    );
  }

  parts.push('<sheetFormatPr defaultRowHeight="15"/>');
  parts.push('<cols>');

  for (let c = 0; c < colCount; c += 1) {
    const width = sheet.columns.length > 0 ? guessWidth(sheet, c) : 12;
    parts.push(
      `<col min="${c + 1}" max="${c + 1}" width="${width}" customWidth="1"/>`,
    );
  }

  parts.push('</cols><sheetData>');

  parts.push('<row r="1">');
  sheet.columns.forEach((column, c) => {
    parts.push(
      inlineString(`${columnLetter(c)}1`, STYLE.header, column.header),
    );
  });
  parts.push('</row>');

  sheet.rows.forEach((row, r) => {
    const rowNumber = r + 2;
    parts.push(`<row r="${rowNumber}">`);

    for (let c = 0; c < sheet.columns.length; c += 1) {
      parts.push(
        cellXml(
          `${columnLetter(c)}${rowNumber}`,
          row[c],
          sheet.columns[c].type,
          offset,
        ),
      );
    }

    parts.push('</row>');
  });

  parts.push('</sheetData>');

  if (filter) {
    parts.push(`<autoFilter ref="A1:${lastRef}"/>`);
  }

  const footerLines = options.printFooterLines ?? [];

  if (footerLines.length > 0) {
    /* in a header/footer string an ampersand starts a code: double it */
    const text = footerLines
      .map((line) => escapeXml(line.replace(/&/g, '&&')))
      .join('&#10;');

    parts.push(
      '<pageMargins left="0.5" right="0.5" top="0.75" bottom="1.1" header="0.3" footer="0.4"/>',
      `<pageSetup orientation="${options.printLandscape ? 'landscape' : 'portrait'}" fitToHeight="0"/>`,
      `<headerFooter><oddFooter>&amp;C${text}</oddFooter></headerFooter>`,
    );
  }

  parts.push('</worksheet>');

  return parts.join('');
}

function stylesXml(): string {
  return (
    XML_HEAD +
    `<styleSheet xmlns="${NS_MAIN}">` +
    '<numFmts count="3">' +
    '<numFmt numFmtId="164" formatCode="#,##0.000"/>' +
    '<numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd"/>' +
    '<numFmt numFmtId="166" formatCode="yyyy\\-mm\\-dd\\ hh:mm"/>' +
    '</numFmts>' +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="11"/><name val="Calibri"/></font>' +
    '</fonts>' +
    '<fills count="3">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFD9E1F2"/><bgColor indexed="64"/></patternFill></fill>' +
    '</fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="8">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>'
  );
}

export function buildXlsx(
  sheets: XlsxSheet[],
  options: XlsxOptions = {},
): Buffer {
  const list: XlsxSheet[] =
    sheets.length > 0 ? sheets : [{ name: 'Sheet1', columns: [], rows: [] }];
  const used = new Set<string>();
  const names = list.map((sheet) => safeSheetName(sheet.name, used));

  const contentTypes =
    XML_HEAD +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    list
      .map(
        (_, i) =>
          `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join('') +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '</Types>';

  const rootRels =
    XML_HEAD +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `<Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/>` +
    '</Relationships>';

  const workbook =
    XML_HEAD +
    `<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">` +
    '<bookViews><workbookView xWindow="0" yWindow="0" windowWidth="24000" windowHeight="12000"/></bookViews>' +
    '<sheets>' +
    names
      .map(
        (name, i) =>
          `<sheet name="${escapeXml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
      )
      .join('') +
    '</sheets></workbook>';

  const workbookRels =
    XML_HEAD +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    list
      .map(
        (_, i) =>
          `<Relationship Id="rId${i + 1}" Type="${NS_REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
      )
      .join('') +
    `<Relationship Id="rId${list.length + 1}" Type="${NS_REL}/styles" Target="styles.xml"/>` +
    '</Relationships>';

  return createZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRels, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbook, 'utf8') },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(workbookRels, 'utf8'),
    },
    { name: 'xl/styles.xml', data: Buffer.from(stylesXml(), 'utf8') },
    ...list.map((sheet, i) => ({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      data: Buffer.from(sheetXml(sheet, options), 'utf8'),
    })),
  ]);
}
