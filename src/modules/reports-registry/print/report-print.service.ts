import { createHash } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import type { CollectedExport } from '../../system-tools/export/export.service';
import type { ExportColumn } from '../../system-tools/export/export.types';

import { BrandingService } from './branding.service';
import { REPORT_PDF_ENGINE } from './pdf-engine';
import { resolveReportFonts } from './pdf-fonts';
import type { PdfEngine } from './pdf-engine';
import { buildPageFooter, renderReportHtml } from './report-html.renderer';
import type {
  PrintCell,
  PrintColumn,
  PrintColumnType,
  PrintDocument,
} from './report-print.types';

const APP = 'app';

export interface PrintOptions {
  kind:
    'report_print' | 'report_run' | 'export_print' | 'role_matrix' | 'adhoc';
  reportCode: string | null;
  branchId: string | null;
  params: Record<string, unknown>;
  runId?: string | null;
  issuedReportId?: string | null;
  autoprint?: boolean;
  watermark?: string | null;
}

export interface PrintedFile {
  id: string;
  filename: string;
  contentType: string;
  data: Buffer;
  engine: string;
  extension: 'pdf' | 'html';
  sha256: string;
}

function slug(title: string): string {
  const cleaned = title
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');

  return cleaned === '' ? 'report' : cleaned.slice(0, 60);
}

function printType(type: ExportColumn['type']): PrintColumnType {
  switch (type) {
    case 'money':
    case 'number':
    case 'integer':
    case 'percent':
    case 'date':
    case 'datetime':
      return type;
    default:
      return 'text';
  }
}

function printCell(value: unknown): PrintCell {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
    return value;

  return JSON.stringify(value);
}

/*
 * Turns a system-tools export (first sheet) into a printable document;
 * money columns get a totals row.
 */
export function documentFromExport(
  part: CollectedExport,
  lang: 'ar' | 'en',
  orientation: 'portrait' | 'landscape' | undefined,
): PrintDocument {
  const table = part.tables[0];
  const columns: PrintColumn[] = (table?.columns ?? []).map((c, index) => ({
    key: `c${String(index)}`,
    label: lang === 'ar' ? c.header_ar : c.header,
    type: printType(c.type),
  }));
  const rows: Record<string, PrintCell>[] = (table?.rows ?? []).map((row) => {
    const out: Record<string, PrintCell> = {};

    columns.forEach((c, index) => {
      out[c.key] = printCell(row[index]);
    });

    return out;
  });
  const totals: Record<string, PrintCell> = {};
  let hasTotals = false;

  columns.forEach((c) => {
    if (c.type !== 'money') return;

    let acc = new Decimal(0);

    for (const row of rows) {
      const v = row[c.key];

      if (v !== null && v !== undefined && v !== '') {
        try {
          acc = acc.plus(new Decimal(typeof v === 'boolean' ? 0 : v));
        } catch {
          /* a non numeric cell is not summed */
        }
      }
    }

    totals[c.key] = acc.toFixed(4);
    hasTotals = true;
  });

  return {
    title: lang === 'ar' ? part.title_ar : part.title,
    description: null,
    filters: Object.entries(part.filters).map(([label, value]) => ({
      label,
      value,
    })),
    columns,
    rows,
    totals: hasTotals ? totals : null,
    note: part.truncated
      ? lang === 'ar'
        ? 'التقرير جزئي: تم الوصول للحد الأقصى للصفوف، ضيّق الفلاتر.'
        : 'Partial report: the row limit was reached, narrow the filters.'
      : null,
    lang,
    orientation,
  };
}

export function hashDocument(doc: PrintDocument): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        t: doc.title,
        c: doc.columns.map((c) => c.key),
        r: doc.rows,
        f: doc.filters,
      }),
    )
    .digest('hex');
}

@Injectable()
export class ReportPrintService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly branding: BrandingService,
    @Inject(REPORT_PDF_ENGINE) private readonly engine: PdfEngine,
  ) {}

  /* letterhead + layout + (PDF | HTML) + the print record (rpt_exports) */
  async render(
    doc: PrintDocument,
    user: AuthenticatedUserContext,
    options: PrintOptions,
  ): Promise<PrintedFile> {
    const lang = doc.lang ?? 'ar';
    const branding = await this.branding.resolve(options.branchId, lang);
    const printedAt = new Date();
    const html = renderReportHtml(doc, branding, {
      printedByName: user.user.full_name,
      printedAt,
      autoprint: options.autoprint === true,
      watermark: options.watermark ?? null,
      fontCss:
        resolveReportFonts({
          fontPath: process.env.REPORT_FONT_PATH,
          fontPackage: process.env.REPORT_FONT_PACKAGE,
        })?.css ?? null,
    });
    const result = await this.engine.render(html, {
      paper: branding.paper_size,
      landscape: doc.orientation === 'landscape',
      footer: buildPageFooter(branding, printedAt, lang),
    });
    const sha = createHash('sha256').update(result.data).digest('hex');
    const stamp = printedAt.toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const filename = `${slug(doc.title)}-${stamp}.${result.extension}`;
    const [row] = await this.databaseService
      .getConnection()('rpt_exports')
      .withSchema(APP)
      .insert({
        kind: options.kind,
        report_code: options.reportCode,
        title: doc.title.slice(0, 200),
        format: result.extension,
        engine: result.engine,
        params: JSON.stringify(options.params),
        file_name: filename,
        content_sha256: sha,
        size_bytes: result.data.length,
        row_count: doc.rows.length,
        run_id: options.runId ?? null,
        issued_report_id: options.issuedReportId ?? null,
        branch_id: options.branchId,
        created_by: user.claims.sub,
        created_by_name: user.user.full_name,
      })
      .returning<{ id: string }[]>('id');

    return {
      id: row.id,
      filename,
      contentType: result.contentType,
      data: result.data,
      engine: result.engine,
      extension: result.extension,
      sha256: sha,
    };
  }

  async list(
    user: AuthenticatedUserContext,
    seeAll: boolean,
    query: { page: number; limit: number; kind?: string },
  ): Promise<{
    items: Record<string, unknown>[];
    total: number;
    page: number;
    limit: number;
  }> {
    const build = () => {
      const q = this.databaseService
        .getConnection()('rpt_exports')
        .withSchema(APP);

      if (!seeAll) void q.where({ created_by: user.claims.sub });
      if (query.kind) void q.where({ kind: query.kind });

      return q;
    };
    const [items, count] = await Promise.all([
      build()
        .select<Record<string, unknown>[]>('*')
        .orderBy('created_at', 'desc')
        .limit(query.limit)
        .offset((query.page - 1) * query.limit),
      build().count<{ count: string }[]>({ count: '*' }).first(),
    ]);

    return {
      items,
      total: Number(count?.count ?? 0),
      page: query.page,
      limit: query.limit,
    };
  }
}
