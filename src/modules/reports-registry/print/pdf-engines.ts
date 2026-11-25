import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Logger } from '@nestjs/common';

import { HtmlPrintEngine } from './pdf-engine';
import {
  FOOTER_TEMPLATE_BOTTOM_MARGIN,
  buildFooterTemplate,
  stripInPageFooter,
} from './page-footer';
import { pureEngineStatus } from './pdf-pure';
import type {
  PdfEngine,
  PdfRenderOptions,
  PdfRenderResult,
} from './pdf-engine';

/*
 * N3_EXPORTS: REAL PDF engines for the print-ready HTML of the report
 * renderer. Chromium is the only engine that shapes and orders Arabic text
 * correctly (pdfkit and similar libraries do not do bidi / contextual
 * shaping), so every engine here drives Chromium:
 *
 *   1. PlaywrightCoreEngine : npm package `playwright-core` (or `playwright`)
 *                             + a Chromium binary (downloaded by playwright
 *                             or given by CHROMIUM_PATH).
 *   2. ChromiumCliEngine    : NO npm package: runs the system Chromium /
 *                             Chrome / Edge binary with --print-to-pdf.
 *   3. HtmlPrintEngine      : print-ready HTML (the browser prints it).
 *
 * REPORT_PDF_ENGINE = auto (default) | playwright | chromium | html
 *   auto       : playwright -> chromium -> html, first one that works
 *   playwright : playwright only, falls back to html if it cannot start
 *   chromium   : CLI only, falls back to html if no binary is found
 *   html       : never a real PDF (previous behaviour)
 * CHROMIUM_PATH : absolute path of the browser binary (optional).
 * Arabic needs an Arabic-capable font installed on the SERVER (for example
 * fonts-noto-core / Noto Sans Arabic): the HTML does not embed fonts.
 */

const RENDER_TIMEOUT_MS = 45000;
const PROBE_TIMEOUT_MS = 8000;
const MAX_PARALLEL = 2;
const PROBE_TTL_MS = 60000;

const CANDIDATE_BINARIES = [
  'chromium',
  'chromium-browser',
  'google-chrome',
  'google-chrome-stable',
  'chrome',
  'microsoft-edge',
  'msedge',
];

const WELL_KNOWN_PATHS = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/snap/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);

  return text.replace(/\n[\s\S]*$/, '').slice(0, 300);
}

export type PdfEngineChoice =
  'auto' | 'playwright' | 'puppeteer' | 'chromium' | 'pure' | 'html';

export interface PdfEngineStatus {
  configured: PdfEngineChoice;
  /* name of the engine that would produce the next file */
  active: string;
  /* a real PDF can be produced right now */
  pdf_available: boolean;
  playwright_package: string | null;
  chromium_binary: string | null;
  /* T1 additions */
  puppeteer_package: string | null;
  pure_js_available: boolean;
  font_source: string | null;
  detail: string;
}

/* a tiny counting semaphore so a burst of exports cannot start 50 browsers */
class Gate {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  async enter(): Promise<void> {
    if (this.running < MAX_PARALLEL) {
      this.running += 1;

      return;
    }

    await new Promise<void>((resolve) => {
      this.waiting.push(resolve);
    });
    this.running += 1;
  }

  leave(): void {
    this.running -= 1;

    const next = this.waiting.shift();

    if (next) {
      next();
    }
  }
}

const GATE = new Gate();

function run(
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        resolve({ ok: error === null, stdout: String(stdout) });
      },
    );
  });
}

/* the print dialog script is for browsers; a PDF engine must not run it */
function stripAutoprint(html: string): string {
  return html.replace(
    /<script>window\.addEventListener\("load",function\(\)\{window\.print\(\);\}\);<\/script>/,
    '',
  );
}

function paperSize(paper: PdfRenderOptions['paper']): {
  width: string;
  height: string;
} {
  switch (paper) {
    case 'A5':
      return { width: '148mm', height: '210mm' };
    case 'Letter':
      return { width: '8.5in', height: '11in' };
    default:
      return { width: '210mm', height: '297mm' };
  }
}

/* ------------------------------------------------------------------ */
/* Chromium command line                                               */
/* ------------------------------------------------------------------ */

let binaryCache: {
  at: number;
  configured: string;
  value: string | null;
} | null = null;

/* path of a working Chromium-family binary, or null (cached for a minute) */
export async function findChromiumBinary(
  configured: string | undefined,
): Promise<string | null> {
  const configuredKey = configured?.trim() ?? '';

  if (
    binaryCache &&
    binaryCache.configured === configuredKey &&
    Date.now() - binaryCache.at < PROBE_TTL_MS
  ) {
    return binaryCache.value;
  }

  const list: string[] = [];

  if (configured && configured.trim() !== '') {
    list.push(configured.trim());
  }

  list.push(
    ...WELL_KNOWN_PATHS.filter((p) => existsSync(p)),
    ...CANDIDATE_BINARIES,
  );

  let found: string | null = null;

  for (const candidate of list) {
    const probe = await run(candidate, ['--version'], PROBE_TIMEOUT_MS);

    if (probe.ok) {
      found = candidate;
      break;
    }
  }

  binaryCache = { at: Date.now(), configured: configuredKey, value: found };

  return found;
}

export class ChromiumCliEngine implements PdfEngine {
  readonly name = 'chromium';
  private readonly logger = new Logger(ChromiumCliEngine.name);
  private readonly fallback = new HtmlPrintEngine();

  constructor(private readonly configuredPath: string | undefined) {}

  /* the page size and orientation come from the @page rule of the HTML */
  async render(html: string): Promise<PdfRenderResult> {
    const binary = await findChromiumBinary(this.configuredPath);

    if (!binary) {
      this.logger.warn(
        'No Chromium / Chrome binary found, returning print-ready HTML.',
      );

      return {
        ...(await this.fallback.render(html)),
        engine: 'html(fallback)',
      };
    }

    await GATE.enter();

    let dir: string | null = null;

    try {
      dir = await mkdtemp(join(tmpdir(), 'rms-pdf-'));

      const input = join(dir, 'report.html');
      const output = join(dir, 'report.pdf');

      await writeFile(input, stripAutoprint(html), 'utf8');

      const result = await run(
        binary,
        [
          '--headless',
          '--disable-gpu',
          '--no-sandbox',
          '--disable-dev-shm-usage',
          '--no-pdf-header-footer',
          '--run-all-compositor-stages-before-draw',
          `--user-data-dir=${join(dir, 'profile')}`,
          `--print-to-pdf=${output}`,
          pathToFileURL(input).toString(),
        ],
        RENDER_TIMEOUT_MS,
      );

      if (!existsSync(output)) {
        throw new Error(
          result.ok
            ? 'the browser produced no file'
            : 'the browser failed or timed out',
        );
      }

      const data = await readFile(output);

      if (
        data.length < 100 ||
        data.subarray(0, 4).toString('latin1') !== '%PDF'
      ) {
        throw new Error('the browser output is not a PDF');
      }

      return {
        data,
        contentType: 'application/pdf',
        extension: 'pdf',
        engine: this.name,
      };
    } catch (error) {
      this.logger.warn(
        `Chromium CLI failed, returning print-ready HTML: ${firstLine(error)}`,
      );
      binaryCache = null;

      return {
        ...(await this.fallback.render(html)),
        engine: 'html(fallback)',
      };
    } finally {
      GATE.leave();

      if (dir) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* playwright-core                                                     */
/* ------------------------------------------------------------------ */

interface PwPage {
  setContent(
    html: string,
    options?: { waitUntil?: string; timeout?: number },
  ): Promise<void>;
  pdf(options: {
    width: string;
    height: string;
    landscape: boolean;
    printBackground: boolean;
    preferCSSPageSize: boolean;
    displayHeaderFooter?: boolean;
    headerTemplate?: string;
    footerTemplate?: string;
    margin: { top: string; bottom: string; left: string; right: string };
  }): Promise<Buffer>;
}

interface PwBrowser {
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
}

interface PwModule {
  chromium: {
    launch(options?: {
      args?: string[];
      executablePath?: string;
      timeout?: number;
    }): Promise<PwBrowser>;
  };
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

/* the module name is a variable: no compile-time dependency on the package */
async function loadPlaywright(): Promise<{
  module: PwModule;
  packageName: string;
} | null> {
  for (const packageName of ['playwright-core', 'playwright']) {
    try {
      const loaded: unknown = await import(packageName);
      const candidate = isPwModule(loaded)
        ? loaded
        : isPwModule((loaded as { default?: unknown }).default)
          ? ((loaded as { default: unknown }).default as PwModule)
          : null;

      if (candidate) {
        return { module: candidate, packageName };
      }
    } catch {
      /* not installed: try the next name */
    }
  }

  return null;
}

export class PlaywrightCoreEngine implements PdfEngine {
  readonly name = 'playwright';
  private readonly logger = new Logger(PlaywrightCoreEngine.name);
  private readonly fallback: PdfEngine;

  constructor(
    private readonly executablePath: string | undefined,
    fallback: PdfEngine,
  ) {
    this.fallback = fallback;
  }

  async render(
    html: string,
    options: PdfRenderOptions,
  ): Promise<PdfRenderResult> {
    await GATE.enter();

    let browser: PwBrowser | null = null;

    try {
      const loaded = await loadPlaywright();

      if (!loaded) {
        throw new Error('neither playwright-core nor playwright is installed');
      }

      browser = await loaded.module.chromium.launch({
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
        executablePath:
          this.executablePath && this.executablePath.trim() !== ''
            ? this.executablePath.trim()
            : undefined,
        timeout: RENDER_TIMEOUT_MS,
      });

      const page = await browser.newPage();

      const footer = options.footer ?? null;

      await page.setContent(
        footer ? stripInPageFooter(stripAutoprint(html)) : stripAutoprint(html),
        { waitUntil: 'load', timeout: RENDER_TIMEOUT_MS },
      );

      const size = paperSize(options.paper);
      const data = await page.pdf({
        width: size.width,
        height: size.height,
        landscape: options.landscape,
        printBackground: true,
        preferCSSPageSize: false,
        ...(footer
          ? {
              displayHeaderFooter: true,
              headerTemplate: '<span></span>',
              footerTemplate: buildFooterTemplate(footer),
            }
          : {}),
        margin: {
          top: '14mm',
          bottom: footer ? FOOTER_TEMPLATE_BOTTOM_MARGIN : '14mm',
          left: '12mm',
          right: '12mm',
        },
      });

      return {
        data,
        contentType: 'application/pdf',
        extension: 'pdf',
        engine: this.name,
      };
    } catch (error) {
      this.logger.warn(
        `playwright could not render, trying the next engine: ${firstLine(error)}`,
      );

      return this.fallback.render(html, options);
    } finally {
      GATE.leave();

      if (browser) {
        await browser.close().catch(() => undefined);
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* puppeteer-core (T1)                                                 */
/* ------------------------------------------------------------------ */

interface PupPage {
  setContent(
    html: string,
    options?: { waitUntil?: string; timeout?: number },
  ): Promise<void>;
  evaluateHandle(script: string): Promise<unknown>;
  pdf(options: {
    width: string;
    height: string;
    landscape: boolean;
    printBackground: boolean;
    displayHeaderFooter?: boolean;
    headerTemplate?: string;
    footerTemplate?: string;
    margin: { top: string; bottom: string; left: string; right: string };
  }): Promise<Uint8Array>;
}

interface PupBrowser {
  newPage(): Promise<PupPage>;
  close(): Promise<void>;
}

interface PupModule {
  launch(options: {
    args?: string[];
    executablePath?: string;
    headless?: boolean | string;
    timeout?: number;
  }): Promise<PupBrowser>;
}

function isPupModule(value: unknown): value is PupModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { launch?: unknown }).launch === 'function'
  );
}

async function loadPuppeteer(): Promise<{
  module: PupModule;
  packageName: string;
} | null> {
  for (const packageName of ['puppeteer-core', 'puppeteer']) {
    try {
      const loaded: unknown = await import(packageName);
      const candidate = isPupModule(loaded)
        ? loaded
        : isPupModule((loaded as { default?: unknown }).default)
          ? ((loaded as { default: unknown }).default as PupModule)
          : null;

      if (candidate) {
        return { module: candidate, packageName };
      }
    } catch {
      /* not installed: try the next name */
    }
  }

  return null;
}

export class PuppeteerCoreEngine implements PdfEngine {
  readonly name = 'puppeteer';
  private readonly logger = new Logger(PuppeteerCoreEngine.name);

  constructor(
    private readonly executablePath: string | undefined,
    private readonly fallback: PdfEngine,
  ) {}

  async render(
    html: string,
    options: PdfRenderOptions,
  ): Promise<PdfRenderResult> {
    await GATE.enter();

    let browser: PupBrowser | null = null;

    try {
      const loaded = await loadPuppeteer();

      if (!loaded) {
        throw new Error('neither puppeteer-core nor puppeteer is installed');
      }

      const binary = await findChromiumBinary(this.executablePath);

      browser = await loaded.module.launch({
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
        executablePath: binary ?? undefined,
        headless: true,
        timeout: RENDER_TIMEOUT_MS,
      });

      const page = await browser.newPage();

      const footer = options.footer ?? null;

      await page.setContent(
        footer ? stripInPageFooter(stripAutoprint(html)) : stripAutoprint(html),
        { waitUntil: 'load', timeout: RENDER_TIMEOUT_MS },
      );
      await page.evaluateHandle('document.fonts.ready');

      const size = paperSize(options.paper);
      const bytes = await page.pdf({
        width: size.width,
        height: size.height,
        landscape: options.landscape,
        printBackground: true,
        ...(footer
          ? {
              displayHeaderFooter: true,
              headerTemplate: '<span></span>',
              footerTemplate: buildFooterTemplate(footer),
            }
          : {}),
        margin: {
          top: '14mm',
          bottom: footer ? FOOTER_TEMPLATE_BOTTOM_MARGIN : '14mm',
          left: '12mm',
          right: '12mm',
        },
      });

      return {
        data: Buffer.from(bytes),
        contentType: 'application/pdf',
        extension: 'pdf',
        engine: this.name,
      };
    } catch (error) {
      this.logger.warn(
        `puppeteer could not render, trying the next engine: ${firstLine(error)}`,
      );

      return this.fallback.render(html, options);
    } finally {
      GATE.leave();

      if (browser) {
        await browser.close().catch(() => undefined);
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* factory                                                             */
/* ------------------------------------------------------------------ */

export function parseEngineChoice(value: string | undefined): PdfEngineChoice {
  const v = (value ?? 'auto').trim().toLowerCase();

  if (
    v === 'playwright' ||
    v === 'puppeteer' ||
    v === 'chromium' ||
    v === 'pure' ||
    v === 'html'
  ) {
    return v;
  }

  return 'auto';
}

export function createAutoPdfEngine(
  rawChoice: string | undefined,
  chromiumPath: string | undefined,
): PdfEngine {
  const choice = parseEngineChoice(rawChoice);
  const html = new HtmlPrintEngine();
  const cli = new ChromiumCliEngine(chromiumPath);

  switch (choice) {
    case 'html':
    case 'pure':
      /* 'pure': no browser at all, ReportOutputService renders with the pure-JS engine */
      return html;
    case 'chromium':
      return cli;
    case 'puppeteer':
      return new PuppeteerCoreEngine(chromiumPath, html);
    case 'playwright':
      return new PlaywrightCoreEngine(chromiumPath, html);
    default:
      return new PlaywrightCoreEngine(
        chromiumPath,
        new PuppeteerCoreEngine(chromiumPath, cli),
      );
  }
}

/* what the capabilities endpoint reports (no PDF is rendered) */
export async function probePdfEngine(
  rawChoice: string | undefined,
  chromiumPath: string | undefined,
  fontSettings: { fontPath?: string; fontPackage?: string } = {},
): Promise<PdfEngineStatus> {
  const configured = parseEngineChoice(rawChoice);
  const browserOff = configured === 'html' || configured === 'pure';
  const playwright =
    browserOff || configured === 'chromium' || configured === 'puppeteer'
      ? null
      : await loadPlaywright();
  const puppeteer =
    browserOff || configured === 'chromium' || configured === 'playwright'
      ? null
      : await loadPuppeteer();
  const binary =
    browserOff || configured === 'playwright'
      ? null
      : await findChromiumBinary(chromiumPath);
  const pure =
    configured === 'html'
      ? { available: false, detail: '', font_source: null }
      : pureEngineStatus(fontSettings);

  let active = 'html';
  let detail =
    'No PDF engine is available: reports open as print-ready HTML (browser: Save as PDF).';

  if (playwright && (configured === 'playwright' || configured === 'auto')) {
    active = 'playwright';
    detail = `Using ${playwright.packageName}; the Chromium binary must be installed (npx playwright-core install chromium) or CHROMIUM_PATH set.`;
  } else if (puppeteer && binary) {
    active = 'puppeteer';
    detail = `Using ${puppeteer.packageName} with ${binary}.`;
  } else if (binary) {
    active = 'chromium';
    detail = `Using the system browser at ${binary}.`;
  } else if (pure.available) {
    active = 'pure-js';
    detail = pure.detail;
  }

  return {
    configured,
    active,
    pdf_available: active !== 'html' || pure.available,
    playwright_package: playwright?.packageName ?? null,
    chromium_binary: binary,
    puppeteer_package: puppeteer?.packageName ?? null,
    pure_js_available: pure.available,
    font_source: pure.font_source,
    detail,
  };
}
