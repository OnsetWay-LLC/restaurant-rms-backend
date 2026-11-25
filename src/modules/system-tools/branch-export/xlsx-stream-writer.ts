import { columnLetter, escapeXml, safeSheetName } from '../common/xlsx-writer';

import { ZipFileWriter } from './zip-file-writer';

/*
 * X1: streaming XLSX writer for the branch export. Rows are written to the ZIP while
 * they arrive (inline strings, numbers, booleans), so the workbook never sits in
 * memory. A table longer than a sheet is continued on "name (2)". An index sheet
 * (table, sheet, rows) is written last but listed first.
 */

const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAX_CELL_CHARS = 32000;
/* Excel allows 1,048,576 rows including the header row */
export const XLSX_MAX_DATA_ROWS = 1048575;

export type XlsxCellKind = 'text' | 'number' | 'boolean';

export interface XlsxStreamColumn {
  header: string;
  kind: XlsxCellKind;
}

interface SheetRecord {
  name: string;
  table: string;
  title: string;
  rows: number;
  part: number;
}

function cell(
  ref: string,
  kind: XlsxCellKind,
  value: string | null,
  style: number,
): string {
  if (value === null) {
    return '';
  }

  const s = style === 0 ? '' : ` s="${style}"`;

  if (kind === 'boolean') {
    return `<c r="${ref}" t="b"><v>${value === 't' || value === 'true' ? 1 : 0}</v></c>`;
  }

  if (kind === 'number') {
    return `<c r="${ref}"><v>${value}</v></c>`;
  }

  const safe = escapeXml(
    value.length > MAX_CELL_CHARS ? value.slice(0, MAX_CELL_CHARS) : value,
  );

  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${safe}</t></is></c>`;
}

/* number kind only when the text is a plain number Excel keeps exactly (<= 15 digits) */
export function numberOrText(
  raw: string | null,
  kind: XlsxCellKind,
): XlsxCellKind {
  if (raw === null || kind !== 'number') {
    return kind === 'boolean' ? 'boolean' : 'text';
  }

  return /^-?\d+(\.\d+)?$/.test(raw) &&
    raw.replace(/[-.]/g, '').replace(/^0+/, '').length <= 15
    ? 'number'
    : 'text';
}

export class XlsxStreamWriter {
  private readonly sheets: SheetRecord[] = [];
  private readonly used = new Set<string>();
  private open: {
    record: SheetRecord;
    columns: XlsxStreamColumn[];
    letters: string[];
    rowNo: number;
  } | null = null;

  private tableTitle = '';
  private tableName = '';
  private tableColumns: XlsxStreamColumn[] = [];
  private tablePart = 1;

  constructor(
    private readonly zip: ZipFileWriter,
    private readonly maxRows: number = XLSX_MAX_DATA_ROWS,
  ) {}

  get sheetCount(): number {
    return this.sheets.length;
  }

  private async startSheet(
    table: string,
    title: string,
    columns: XlsxStreamColumn[],
    part: number,
  ): Promise<void> {
    const index = this.sheets.length + 1;
    const label = part === 1 ? title : `${title} ${part}`;
    const name = safeSheetName(label, this.used);
    const record: SheetRecord = { name, table, title, rows: 0, part };

    this.sheets.push(record);

    const letters = columns.map((_, i) => columnLetter(i));

    await this.zip.beginEntry(`xl/worksheets/sheet${index}.xml`);

    const widths = columns
      .map(
        (c, i) =>
          `<col min="${i + 1}" max="${i + 1}" width="${Math.min(40, Math.max(12, c.header.length + 2))}" customWidth="1"/>`,
      )
      .join('');
    const head =
      `${XML_HEAD}<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">` +
      '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' +
      '<selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>' +
      '<sheetFormatPr defaultRowHeight="15"/>' +
      `<cols>${widths}</cols><sheetData>`;
    const headerRow = `<row r="1">${columns.map((c, i) => cell(`${letters[i]}1`, 'text', c.header, 1)).join('')}</row>`;

    await this.zip.write(head + headerRow);
    this.open = { record, columns, letters, rowNo: 1 };
  }

  private async closeSheet(): Promise<void> {
    if (!this.open) {
      return;
    }

    const last = `${this.open.letters[Math.max(0, this.open.letters.length - 1)]}${this.open.rowNo}`;

    await this.zip.write(
      `</sheetData><autoFilter ref="A1:${last}"/></worksheet>`,
    );
    await this.zip.endEntry();
    this.open = null;
  }

  /* start a table: its first sheet is opened now */
  async beginTable(
    table: string,
    title: string,
    columns: XlsxStreamColumn[],
  ): Promise<void> {
    await this.closeSheet();
    this.tableTitle = title;
    this.tableName = table;
    this.tableColumns = columns;
    this.tablePart = 1;
    await this.startSheet(table, title, columns, 1);
  }

  /* rows are arrays of text values (exactly as PostgreSQL printed them) or null */
  async writeRows(rows: (string | null)[][]): Promise<void> {
    let buffer = '';

    for (const row of rows) {
      if (!this.open) {
        throw new Error('No sheet is open.');
      }

      if (this.open.record.rows >= this.maxRows) {
        await this.zip.write(buffer);
        buffer = '';
        await this.closeSheet();
        this.tablePart += 1;
        await this.startSheet(
          this.tableName,
          this.tableTitle,
          this.tableColumns,
          this.tablePart,
        );
      }

      const open = this.open;

      open.rowNo += 1;
      open.record.rows += 1;

      let xml = `<row r="${open.rowNo}">`;

      for (let c = 0; c < open.columns.length; c += 1) {
        const raw = row[c] ?? null;

        xml += cell(
          `${open.letters[c]}${open.rowNo}`,
          numberOrText(raw, open.columns[c].kind),
          raw,
          0,
        );
      }

      buffer += `${xml}</row>`;

      if (buffer.length > 262144) {
        await this.zip.write(buffer);
        buffer = '';
      }
    }

    if (buffer.length > 0) {
      await this.zip.write(buffer);
    }
  }

  /* writes the index sheet, workbook parts and closes the archive */
  async finish(
    indexTitle: string,
    indexHeaders: [string, string, string],
  ): Promise<void> {
    await this.closeSheet();

    const indexNo = this.sheets.length + 1;
    const indexName = safeSheetName(indexTitle, this.used);
    const rows = this.sheets
      .map((s, i) => {
        const r = i + 2;

        return (
          `<row r="${r}">` +
          cell(`A${r}`, 'text', s.table, 0) +
          cell(`B${r}`, 'text', s.name, 0) +
          cell(`C${r}`, 'number', String(s.rows), 0) +
          '</row>'
        );
      })
      .join('');
    const indexXml =
      `${XML_HEAD}<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">` +
      '<cols><col min="1" max="1" width="42" customWidth="1"/><col min="2" max="2" width="34" customWidth="1"/><col min="3" max="3" width="14" customWidth="1"/></cols>' +
      `<sheetData><row r="1">${indexHeaders.map((h, i) => cell(`${columnLetter(i)}1`, 'text', h, 1)).join('')}</row>${rows}</sheetData></worksheet>`;

    await this.zip.addFile(`xl/worksheets/sheet${indexNo}.xml`, indexXml);

    const all = [
      { name: indexName, no: indexNo },
      ...this.sheets.map((s, i) => ({ name: s.name, no: i + 1 })),
    ];
    const contentTypes =
      `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      all
        .map(
          (s) =>
            `<Override PartName="/xl/worksheets/sheet${s.no}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
        )
        .join('') +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '</Types>';
    const rootRels =
      `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
    const workbook =
      `${XML_HEAD}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">` +
      '<bookViews><workbookView xWindow="0" yWindow="0" windowWidth="24000" windowHeight="12000"/></bookViews><sheets>' +
      all
        .map(
          (s, i) =>
            `<sheet name="${escapeXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
        )
        .join('') +
      '</sheets></workbook>';
    const workbookRels =
      `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      all
        .map(
          (s, i) =>
            `<Relationship Id="rId${i + 1}" Type="${NS_REL}/worksheet" Target="worksheets/sheet${s.no}.xml"/>`,
        )
        .join('') +
      `<Relationship Id="rId${all.length + 1}" Type="${NS_REL}/styles" Target="styles.xml"/></Relationships>`;
    const styles =
      `${XML_HEAD}<styleSheet xmlns="${NS_MAIN}">` +
      '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
      '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFD9E1F2"/><bgColor indexed="64"/></patternFill></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
      '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

    await this.zip.addFile('[Content_Types].xml', contentTypes);
    await this.zip.addFile('_rels/.rels', rootRels);
    await this.zip.addFile('xl/workbook.xml', workbook);
    await this.zip.addFile('xl/_rels/workbook.xml.rels', workbookRels);
    await this.zip.addFile('xl/styles.xml', styles);
    await this.zip.finish();
  }
}
