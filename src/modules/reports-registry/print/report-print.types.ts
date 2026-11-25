import type { CertificationStamp } from '../certified-reports.service';

export type PrintAlign = 'start' | 'center' | 'end';

export type PrintColumnType =
  'text' | 'integer' | 'number' | 'money' | 'percent' | 'date' | 'datetime';

export type PrintCell = string | number | boolean | null | undefined;

export interface PrintColumn {
  key: string;
  label: string;
  type?: PrintColumnType;
  /* default: numbers and money at the end, everything else at the start */
  align?: PrintAlign;
}

export interface PrintFilterLine {
  label: string;
  value: string;
}

/*
 * One printable report. The same shape is produced by the report builders,
 * by every system-tools export and by the frontend for any list it wants
 * to print (POST /reports/print).
 */
export interface PrintDocument {
  title: string;
  description?: string | null;
  filters?: PrintFilterLine[];
  columns: PrintColumn[];
  rows: Record<string, PrintCell>[];
  /* the totals row; keys are column keys, missing keys stay empty */
  totals?: Record<string, PrintCell> | null;
  totals_label?: string | null;
  note?: string | null;
  lang?: 'ar' | 'en';
  orientation?: 'portrait' | 'landscape';
  /* certification stamp (certified exports only) */
  stamp?: CertificationStamp | null;
}

/* the letterhead after the company / branch / template fallbacks */
export interface PrintBranding {
  org_name: string;
  address: string | null;
  phone: string | null;
  email: string | null;
  tax_number: string | null;
  /* data: URI, so the file is standalone (no network needed to print) */
  logo_data_uri: string | null;
  footer_note: string | null;
  copyright_text: string;
  accent_color: string;
  paper_size: 'A4' | 'A5' | 'Letter';
  show_printed_by: boolean;
  timezone: string;
}

/*
 * X3: the footer that closes EVERY page (not only the last one), in this
 * fixed order: copyright text, issue date/time, "@ <year>". The page
 * number ("n / N") is an extra line above them.
 */
export interface PageFooter {
  /* 1st line, default onsetwayLLC (print branding copyright_text) */
  copyright: string;
  /* 2nd line, same format as the "printed" line of the report header */
  issued: string;
  /* 3rd line, e.g. "@ 2026" (year of issue) */
  year: string;
  rtl: boolean;
  /* "صفحة" / "Page" and "من" / "of" for the page counter */
  pageWord: string;
  ofWord: string;
}

export interface PrintRenderOptions {
  printedByName: string;
  printedAt: Date;
  /* the HTML opens the print dialog by itself */
  autoprint?: boolean;
  /* extra line under the footer, e.g. a watermark text */
  watermark?: string | null;
  /* T1: embedded @font-face rules (base64) so the file never depends on server fonts */
  fontCss?: string | null;
}
