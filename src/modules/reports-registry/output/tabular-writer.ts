import Decimal from 'decimal.js';

import { buildCsv } from '../../system-tools/common/csv-writer';
import type { CsvValue } from '../../system-tools/common/csv-writer';
import { buildXlsx } from '../../system-tools/common/xlsx-writer';
import type {
  XlsxCellValue,
  XlsxColumnType,
  XlsxSheet,
} from '../../system-tools/common/xlsx-writer';
import {
  buildPageFooter,
  formatCell,
  REPORT_FOOTER_TEXT,
} from '../print/report-html.renderer';
import type {
  PrintBranding,
  PrintCell,
  PrintColumn,
  PrintDocument,
  PrintRenderOptions,
} from '../print/report-print.types';

/*
 * N3_EXPORTS: Excel and CSV output of a printable document.
 *
 * Excel: sheet 1 is the clean data table (header, filter buttons, frozen
 * header, REAL numbers and dates so sums and sorts work, totals as the last
 * row); sheet 2 carries the letterhead block (organisation, address, phone,
 * tax number, title, filters, printed by / at, copyright). Extra documents
 * (the other sheets of a multi-sheet export) become extra data sheets.
 * CSV: UTF-8 with BOM, the first document only, raw values (no thousands
 * separators) so it re-imports cleanly.
 */

const LABELS = {
  ar: {
    info: 'معلومات التقرير',
    field: 'البند',
    value: 'القيمة',
    org: 'المنشأة',
    address: 'العنوان',
    phone: 'الهاتف',
    email: 'البريد',
    tax: 'الرقم الضريبي',
    title: 'التقرير',
    description: 'الوصف',
    printedBy: 'طبعه',
    printedAt: 'تاريخ الطباعة',
    note: 'ملاحظة',
    copyright: 'حقوق النشر',
    totals: 'الإجمالي',
  },
  en: {
    info: 'Report info',
    field: 'Field',
    value: 'Value',
    org: 'Organisation',
    address: 'Address',
    phone: 'Phone',
    email: 'Email',
    tax: 'Tax no.',
    title: 'Report',
    description: 'Description',
    printedBy: 'Printed by',
    printedAt: 'Printed at',
    note: 'Note',
    copyright: 'Copyright',
    totals: 'Total',
  },
} as const;

export function timezoneOffsetMinutes(timezone: string, at: Date): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(at);
    const get = (type: string): number =>
      Number(parts.find((p) => p.type === type)?.value ?? '0');
    const asUtc = Date.UTC(
      get('year'),
      get('month') - 1,
      get('day'),
      get('hour') % 24,
      get('minute'),
      get('second'),
    );

    return Math.round((asUtc - at.getTime()) / 60000);
  } catch {
    return 180;
  }
}

function xlsxType(column: PrintColumn): XlsxColumnType {
  switch (column.type) {
    case 'money':
    case 'number':
    case 'integer':
    case 'percent':
    case 'date':
    case 'datetime':
      return column.type;
    default:
      return 'text';
  }
}

function xlsxCell(value: PrintCell, column: PrintColumn): XlsxCellValue {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  if (column.type === 'percent') {
    try {
      return new Decimal(typeof value === 'boolean' ? (value ? 1 : 0) : value)
        .div(100)
        .toNumber();
    } catch {
      return String(value);
    }
  }

  if (column.type === 'date') {
    return String(value).slice(0, 10);
  }

  return value;
}

function dataSheet(
  doc: PrintDocument,
  name: string,
  lang: 'ar' | 'en',
): XlsxSheet {
  const columns =
    doc.columns.length > 0 ? doc.columns : [{ key: '_', label: '' }];
  const rows: XlsxCellValue[][] = doc.rows.map((row) =>
    columns.map((c) => xlsxCell(row[c.key], c)),
  );

  if (doc.totals) {
    const totals = doc.totals;

    rows.push(
      columns.map((c, index) => {
        const raw = totals[c.key];

        if (raw === undefined || raw === null) {
          return index === 0 ? (doc.totals_label ?? LABELS[lang].totals) : null;
        }

        return xlsxCell(raw, c);
      }),
    );
  }

  return {
    name,
    columns: columns.map((c) => ({ header: c.label, type: xlsxType(c) })),
    rows,
  };
}

function infoSheet(
  doc: PrintDocument,
  branding: PrintBranding,
  options: PrintRenderOptions,
  lang: 'ar' | 'en',
): XlsxSheet {
  const t = LABELS[lang];
  const rows: XlsxCellValue[][] = [];
  const add = (label: string, value: string | null | undefined): void => {
    if (value !== null && value !== undefined && value.trim() !== '') {
      rows.push([label, value]);
    }
  };

  add(t.org, branding.org_name);
  add(t.address, branding.address);
  add(t.phone, branding.phone);
  add(t.email, branding.email);
  add(t.tax, branding.tax_number);
  add(t.title, doc.title);
  add(t.description, doc.description);

  for (const f of doc.filters ?? []) {
    add(f.label, f.value);
  }

  add(t.note, doc.note);

  if (branding.show_printed_by) {
    add(t.printedBy, options.printedByName);
  }

  rows.push([t.printedAt, options.printedAt]);
  add(t.copyright, REPORT_FOOTER_TEXT);

  return {
    name: t.info,
    columns: [
      { header: t.field, width: 28 },
      { header: t.value, width: 70 },
    ],
    rows,
    autoFilter: false,
  };
}

export function buildReportXlsx(
  doc: PrintDocument,
  extra: PrintDocument[],
  branding: PrintBranding,
  options: PrintRenderOptions,
): Buffer {
  const lang = doc.lang ?? 'ar';
  const sheets: XlsxSheet[] = [dataSheet(doc, doc.title, lang)];

  for (const more of extra) {
    sheets.push(dataSheet(more, more.title, lang));
  }

  sheets.push(infoSheet(doc, branding, options, lang));

  /* X3: Excel print footer on every printed page: copyright, issue date/time, "@ year" */
  const pageFooter = buildPageFooter(branding, options.printedAt, lang);

  return buildXlsx(sheets, {
    rtl: lang === 'ar',
    tzOffsetMinutes: timezoneOffsetMinutes(
      branding.timezone,
      options.printedAt,
    ),
    printFooterLines: [
      pageFooter.copyright,
      pageFooter.issued,
      pageFooter.year,
    ].filter((line) => line !== ''),
    printLandscape: doc.orientation === 'landscape',
  });
}

export function buildReportCsv(
  doc: PrintDocument,
  branding: PrintBranding,
): Buffer {
  const lang = doc.lang ?? 'ar';
  const columns =
    doc.columns.length > 0 ? doc.columns : [{ key: '_', label: '' }];
  const rows: CsvValue[][] = doc.rows.map((row) =>
    columns.map((c): CsvValue => {
      const v = row[c.key];

      if (v === null || v === undefined) {
        return null;
      }

      if (c.type === 'datetime') {
        return formatCell(v, c, branding.timezone, 'en');
      }

      return v;
    }),
  );

  if (doc.totals) {
    const totals = doc.totals;

    rows.push(
      columns.map((c, index): CsvValue => {
        const raw = totals[c.key];

        if (raw === undefined || raw === null) {
          return index === 0 ? (doc.totals_label ?? LABELS[lang].totals) : null;
        }

        return raw;
      }),
    );
  }

  /* the fixed report footer + issue time, as the last line of the file */
  rows.push(
    columns.map((_c, index): CsvValue =>
      index === 0
        ? `${REPORT_FOOTER_TEXT} — ${new Date().toISOString()}`
        : null,
    ),
  );

  return buildCsv(
    columns.map((c) => c.label),
    rows,
  );
}
