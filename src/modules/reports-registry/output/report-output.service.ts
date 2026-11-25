import { createHash } from 'node:crypto';

import {
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import {
  CSV_CONTENT_TYPE,
  XLSX_CONTENT_TYPE,
} from '../../system-tools/common/send-file';
import { BrandingService } from '../print/branding.service';
import { REPORT_PDF_ENGINE } from '../print/pdf-engine';
import type { PdfEngine } from '../print/pdf-engine';
import { probePdfEngine } from '../print/pdf-engines';
import { resolveReportFonts } from '../print/pdf-fonts';
import type { FontSettings } from '../print/pdf-fonts';
import { PurePdfError, renderPurePdf } from '../print/pdf-pure';
import type { PdfEngineStatus } from '../print/pdf-engines';
import {
  buildPageFooter,
  renderReportHtml,
} from '../print/report-html.renderer';
import type {
  PrintBranding,
  PrintRenderOptions,
} from '../print/report-print.types';

import { buildDocx, DOCX_CONTENT_TYPE } from './docx-writer';
import { FORMAT_LABELS, OUTPUT_FORMATS } from './output.types';
import type { OutputFile, OutputFormat, ResolvedSource } from './output.types';
import { buildReportCsv, buildReportXlsx } from './tabular-writer';

const APP = 'app';

export interface FormatCapability {
  format: OutputFormat;
  label: string;
  label_ar: string;
  extension: string;
  content_type: string;
  enabled: boolean;
  /* can be produced right now on this server */
  available: boolean;
  note: string | null;
}

export interface OutputSettings {
  enabled_formats: OutputFormat[];
  pdf_html_fallback: boolean;
}

export interface OutputCapabilities {
  formats: FormatCapability[];
  pdf_engine: PdfEngineStatus;
  settings: OutputSettings;
}

function slug(title: string): string {
  const cleaned = title
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');

  return cleaned === '' ? 'report' : cleaned.slice(0, 60);
}

function isFormat(value: unknown): value is OutputFormat {
  return (
    typeof value === 'string' &&
    (OUTPUT_FORMATS as readonly string[]).includes(value)
  );
}

/*
 * N3_EXPORTS: one place that writes a report in the requested format and
 * records it in rpt_exports (format column = pdf | xlsx | docx | csv | html).
 *   pdf  : print-ready HTML through the PDF engine (Chromium, see pdf-engines.ts)
 *   html : the same page, opened in the browser (print dialog optional)
 *   xlsx : data sheet(s) with real numbers + a letterhead info sheet
 *   docx : letterhead Word document (hand written OOXML, no npm package)
 *   csv  : UTF-8 with BOM, first table only
 */
@Injectable()
export class ReportOutputService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly branding: BrandingService,
    private readonly config: ConfigService,
    @Inject(REPORT_PDF_ENGINE) private readonly pdfEngine: PdfEngine,
  ) {}

  /* T1: env REPORT_FONT_PATH / REPORT_FONT_PACKAGE (see NOTES_T1.md) */
  private fontSettings(): FontSettings {
    return {
      fontPath: this.config.get<string>('REPORT_FONT_PATH'),
      fontPackage: this.config.get<string>('REPORT_FONT_PACKAGE'),
    };
  }

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* ------------------------------ settings --------------------------- */

  async settings(): Promise<OutputSettings> {
    const rows = await this.db()('rpt_output_settings')
      .withSchema(APP)
      .select<{ key: string; value: unknown }[]>('key', 'value');
    const enabled = rows.find((r) => r.key === 'enabled_formats')?.value;
    const fallback = rows.find((r) => r.key === 'pdf_html_fallback')?.value;
    const formats = Array.isArray(enabled) ? enabled.filter(isFormat) : [];

    return {
      enabled_formats: formats.length > 0 ? formats : [...OUTPUT_FORMATS],
      pdf_html_fallback: fallback === true,
    };
  }

  async saveSettings(
    next: { enabled_formats: OutputFormat[]; pdf_html_fallback?: boolean },
    user: AuthenticatedUserContext,
  ): Promise<{ before: OutputSettings; after: OutputSettings }> {
    const before = await this.settings();
    const stamp = { updated_at: new Date(), updated_by: user.claims.sub };
    const enabled = [...new Set(next.enabled_formats)];

    await this.db()('rpt_output_settings')
      .withSchema(APP)
      .insert({
        key: 'enabled_formats',
        value: JSON.stringify(enabled),
        ...stamp,
      })
      .onConflict('key')
      .merge({ value: JSON.stringify(enabled), ...stamp });

    if (next.pdf_html_fallback !== undefined) {
      await this.db()('rpt_output_settings')
        .withSchema(APP)
        .insert({
          key: 'pdf_html_fallback',
          value: JSON.stringify(next.pdf_html_fallback),
          ...stamp,
        })
        .onConflict('key')
        .merge({ value: JSON.stringify(next.pdf_html_fallback), ...stamp });
    }

    return { before, after: await this.settings() };
  }

  /* ---------------------------- capabilities ------------------------- */

  async capabilities(): Promise<OutputCapabilities> {
    const [settings, pdf] = await Promise.all([
      this.settings(),
      probePdfEngine(
        this.config.get<string>('REPORT_PDF_ENGINE'),
        this.config.get<string>('CHROMIUM_PATH'),
        this.fontSettings(),
      ),
    ]);
    const types: Record<OutputFormat, string> = {
      pdf: 'application/pdf',
      xlsx: XLSX_CONTENT_TYPE,
      docx: DOCX_CONTENT_TYPE,
      csv: CSV_CONTENT_TYPE,
      html: 'text/html; charset=utf-8',
    };
    const formats: FormatCapability[] = OUTPUT_FORMATS.map((format) => ({
      format,
      label: FORMAT_LABELS[format].en,
      label_ar: FORMAT_LABELS[format].ar,
      extension: FORMAT_LABELS[format].extension,
      content_type: types[format],
      enabled: settings.enabled_formats.includes(format),
      available:
        format === 'pdf'
          ? pdf.pdf_available || settings.pdf_html_fallback
          : true,
      note:
        format === 'pdf' && !pdf.pdf_available
          ? 'No PDF engine on the server: install an Arabic font (npm i @fontsource/cairo) for the built-in engine, or Chromium, or use format=html and print from the browser.'
          : format === 'csv'
            ? 'First table only.'
            : null,
    }));

    return { formats, pdf_engine: pdf, settings };
  }

  /* ------------------------------ render ----------------------------- */

  async render(
    source: ResolvedSource,
    format: OutputFormat,
    user: AuthenticatedUserContext,
    options: { autoprint?: boolean; allowHtmlFallback?: boolean },
  ): Promise<OutputFile> {
    const settings = await this.settings();

    if (!settings.enabled_formats.includes(format)) {
      throw new UnprocessableEntityException({
        code: 'FORMAT_DISABLED',
        message: `The format '${format}' is switched off in the output settings.`,
        enabled_formats: settings.enabled_formats,
      });
    }

    const doc = source.doc;
    const lang = doc.lang ?? 'ar';
    const branding: PrintBranding = await this.branding.resolve(
      source.branchId,
      lang,
    );
    const printedAt = new Date();
    const renderOptions: PrintRenderOptions = {
      printedByName: user.user.full_name,
      printedAt,
      autoprint: options.autoprint === true,
      watermark: null,
      fontCss:
        format === 'html' || format === 'pdf'
          ? (resolveReportFonts(this.fontSettings())?.css ?? null)
          : null,
    };
    let data: Buffer;
    let contentType: string;
    let extension: string;
    let engine: string = format;
    let produced: OutputFormat = format;

    switch (format) {
      case 'xlsx':
        data = buildReportXlsx(doc, source.extra, branding, renderOptions);
        contentType = XLSX_CONTENT_TYPE;
        extension = 'xlsx';
        engine = 'builtin-xlsx';
        break;
      case 'csv':
        data = buildReportCsv(doc, branding);
        contentType = CSV_CONTENT_TYPE;
        extension = 'csv';
        engine = 'builtin-csv';
        break;
      case 'docx':
        data = buildDocx(doc, branding, renderOptions);
        contentType = DOCX_CONTENT_TYPE;
        extension = 'docx';
        engine = 'builtin-docx';
        break;
      case 'html': {
        data = Buffer.from(
          renderReportHtml(doc, branding, renderOptions),
          'utf8',
        );
        contentType = 'text/html; charset=utf-8';
        extension = 'html';
        engine = 'html';
        break;
      }
      default: {
        const html = renderReportHtml(doc, branding, {
          ...renderOptions,
          autoprint: false,
        });
        const result = await this.pdfEngine.render(html, {
          paper: branding.paper_size,
          landscape: doc.orientation === 'landscape',
          footer: buildPageFooter(branding, printedAt, lang),
        });

        const pdfFonts =
          result.extension !== 'pdf'
            ? resolveReportFonts(this.fontSettings())
            : null;
        let pure: Buffer | null = null;

        if (pdfFonts) {
          try {
            pure = renderPurePdf(
              {
                doc,
                branding,
                options: renderOptions,
                paper: branding.paper_size,
                landscape: doc.orientation === 'landscape',
              },
              pdfFonts,
            );
          } catch (error) {
            if (!(error instanceof PurePdfError)) {
              throw error;
            }
          }
        }

        if (pure) {
          data = pure;
          contentType = 'application/pdf';
          extension = 'pdf';
          engine = 'pure-js';
        } else if (result.extension !== 'pdf') {
          if (
            options.allowHtmlFallback !== true &&
            !settings.pdf_html_fallback
          ) {
            throw new ServiceUnavailableException({
              statusCode: 503,
              code: 'PDF_ENGINE_UNAVAILABLE',
              message:
                'This server cannot create PDF files: no Chromium and no Arabic font for the built-in engine. Install the font (npm i @fontsource/cairo, or set REPORT_FONT_PATH to a .ttf file) or Chromium (set CHROMIUM_PATH), or use format=html and print from the browser.',
            });
          }

          /* the fallback page is the print-ready HTML, with the print dialog when asked */
          data = Buffer.from(
            renderReportHtml(doc, branding, renderOptions),
            'utf8',
          );
          contentType = 'text/html; charset=utf-8';
          extension = 'html';
          engine = 'html(fallback)';
          produced = 'html';
        } else {
          data = result.data;
          contentType = result.contentType;
          extension = 'pdf';
          engine = result.engine;
        }
      }
    }

    const sha = createHash('sha256').update(data).digest('hex');
    const stamp = printedAt.toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const filename = `${slug(doc.title)}-${stamp}.${extension}`;
    const [row] = await this.db()('rpt_exports')
      .withSchema(APP)
      .insert({
        kind: source.kind,
        report_code: source.reportCode,
        title: doc.title.slice(0, 200),
        format: extension,
        engine,
        params: JSON.stringify(source.params),
        file_name: filename,
        content_sha256: sha,
        size_bytes: data.length,
        row_count: doc.rows.length,
        run_id: source.runId,
        issued_report_id: null,
        branch_id: source.branchId,
        created_by: user.claims.sub,
        created_by_name: user.user.full_name,
      })
      .returning<{ id: string }[]>('id');

    return {
      id: row.id,
      filename,
      contentType,
      data,
      format: produced,
      engine,
      sha256: sha,
    };
  }
}
