import { Logger } from '@nestjs/common';

import type { PageFooter } from './report-print.types';

/*
 * SWAP POINT for real PDF files.
 *
 * The project has no PDF library (no pdfkit / puppeteer / playwright in
 * package.json, and the build machine has no network), so the default
 * engine returns the print-ready HTML (A4 CSS, RTL, standalone) that the
 * browser saves as PDF (Ctrl+P > Save as PDF, or autoprint=1).
 *
 * To produce real PDF bytes on the server:
 *   1. `npm i playwright` and `npx playwright install chromium`
 *   2. set env REPORT_PDF_ENGINE=playwright
 * PlaywrightPdfEngine loads the package lazily; if it is missing or the
 * browser cannot start it falls back to HTML and says so in `engine`.
 * Any other library only has to implement PdfEngine and be returned by
 * createPdfEngine(); nothing else in the module knows the engine.
 */

export interface PdfRenderOptions {
  paper: 'A4' | 'A5' | 'Letter';
  landscape: boolean;
  /* X3: repeated on every page (Chromium footerTemplate for browser engines) */
  footer?: PageFooter | null;
}

export interface PdfRenderResult {
  data: Buffer;
  contentType: string;
  extension: 'pdf' | 'html';
  /* 'html', 'playwright' or 'html(fallback)' */
  engine: string;
}

export interface PdfEngine {
  readonly name: string;
  render(html: string, options: PdfRenderOptions): Promise<PdfRenderResult>;
}

export const REPORT_PDF_ENGINE = Symbol('REPORT_PDF_ENGINE');

export class HtmlPrintEngine implements PdfEngine {
  readonly name = 'html';

  render(html: string): Promise<PdfRenderResult> {
    return Promise.resolve({
      data: Buffer.from(html, 'utf8'),
      contentType: 'text/html; charset=utf-8',
      extension: 'html',
      engine: this.name,
    });
  }
}

interface PwPage {
  setContent(html: string, options?: { waitUntil?: string }): Promise<void>;
  pdf(options: {
    format: string;
    landscape: boolean;
    printBackground: boolean;
    margin: { top: string; bottom: string; left: string; right: string };
  }): Promise<Buffer>;
}

interface PwBrowser {
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
}

interface PwModule {
  chromium: { launch(options?: { args?: string[] }): Promise<PwBrowser> };
}

function isPwModule(value: unknown): value is PwModule {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const chromium = (value as { chromium?: unknown }).chromium;

  return (
    typeof chromium === 'object' &&
    chromium !== null &&
    typeof (chromium as { launch?: unknown }).launch === 'function'
  );
}

export class PlaywrightPdfEngine implements PdfEngine {
  readonly name = 'playwright';
  private readonly logger = new Logger(PlaywrightPdfEngine.name);
  private readonly fallback = new HtmlPrintEngine();

  async render(
    html: string,
    options: PdfRenderOptions,
  ): Promise<PdfRenderResult> {
    let browser: PwBrowser | null = null;

    try {
      /* variable name: no compile-time dependency on the package */
      const moduleName = 'playwright';
      const loaded: unknown = await import(moduleName);

      if (!isPwModule(loaded)) {
        throw new Error('playwright package has no chromium launcher');
      }

      browser = await loaded.chromium.launch({ args: ['--no-sandbox'] });

      const page = await browser.newPage();

      await page.setContent(html, { waitUntil: 'load' });

      const data = await page.pdf({
        format: options.paper,
        landscape: options.landscape,
        printBackground: true,
        margin: { top: '14mm', bottom: '14mm', left: '12mm', right: '12mm' },
      });

      return {
        data,
        contentType: 'application/pdf',
        extension: 'pdf',
        engine: this.name,
      };
    } catch (error) {
      this.logger.warn(
        `PDF engine unavailable, returning print-ready HTML: ${error instanceof Error ? error.message : String(error)}`,
      );

      const result = await this.fallback.render(html);

      return { ...result, engine: 'html(fallback)' };
    } finally {
      if (browser) {
        await browser.close().catch(() => undefined);
      }
    }
  }
}

export function createPdfEngine(name: string | undefined): PdfEngine {
  return name === 'playwright'
    ? new PlaywrightPdfEngine()
    : new HtmlPrintEngine();
}
