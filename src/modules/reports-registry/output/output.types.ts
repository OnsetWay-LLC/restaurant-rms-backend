import type { PrintDocument } from '../print/report-print.types';

export const OUTPUT_FORMATS = ['pdf', 'xlsx', 'docx', 'csv', 'html'] as const;

export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export type OutputKind =
  'report_print' | 'report_run' | 'export_print' | 'role_matrix' | 'adhoc';

/* one report ready to be written in any format */
export interface ResolvedSource {
  doc: PrintDocument;
  /* the other sheets of a multi-sheet export (Excel only) */
  extra: PrintDocument[];
  kind: OutputKind;
  reportCode: string | null;
  branchId: string | null;
  params: Record<string, unknown>;
  runId: string | null;
}

export interface OutputFile {
  id: string;
  filename: string;
  contentType: string;
  data: Buffer;
  format: OutputFormat | 'html';
  engine: string;
  sha256: string;
}

export const FORMAT_LABELS: Record<
  OutputFormat,
  { en: string; ar: string; extension: string }
> = {
  pdf: { en: 'PDF', ar: 'ملف PDF', extension: 'pdf' },
  xlsx: { en: 'Excel', ar: 'إكسل', extension: 'xlsx' },
  docx: { en: 'Word', ar: 'وورد', extension: 'docx' },
  csv: { en: 'CSV', ar: 'CSV', extension: 'csv' },
  html: { en: 'Print preview', ar: 'معاينة الطباعة', extension: 'html' },
};
