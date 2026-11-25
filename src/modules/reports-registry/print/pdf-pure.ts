import { deflateSync, inflateSync } from 'node:zlib';

import { isArabicCode, visualOrder } from './pdf-arabic';
import { resolveReportFonts } from './pdf-fonts';
import type { FontScript, ReportFonts } from './pdf-fonts';
import { parseFont } from './pdf-sfnt';
import type { ParsedFont } from './pdf-sfnt';
import {
  alignOf,
  buildPageFooter,
  formatCell,
  formatLongDate,
  LABELS,
  safeColor,
} from './report-html.renderer';
import type {
  PrintBranding,
  PrintCell,
  PrintColumn,
  PrintDocument,
  PrintRenderOptions,
} from './report-print.types';

/*
 * T1_REPORTS_IO: the PURE JavaScript PDF writer. It needs no browser and no
 * npm package: it reads the embedded font (pdf-fonts.ts), shapes and orders
 * the Arabic text itself (pdf-arabic.ts) and writes the PDF objects
 * (Type0 / CIDFontType2 / Identity-H font, content streams, optional logo).
 * It is the fallback when no Chromium is installed, so a PDF is always
 * produced as long as one TrueType font with Arabic glyphs is found.
 *
 * Layout: letterhead, title, filters, a bordered table with a repeated header
 * row and wrapped cells, a totals row, note, certification stamp, printed-by
 * line, footer and "page n of N". RTL for Arabic reports (first column on the
 * right).
 */

export type PaperName = 'A4' | 'A5' | 'Letter';

export interface PurePdfInput {
  doc: PrintDocument;
  branding: PrintBranding;
  options: PrintRenderOptions;
  paper: PaperName;
  landscape: boolean;
}

export class PurePdfError extends Error {}

const PAPER: Record<PaperName, [number, number]> = {
  A4: [595.28, 841.89],
  A5: [419.53, 595.28],
  Letter: [612, 792],
};

const MARGIN = 34;
const FOOTER_SPACE = 58;
const BODY_SIZE = 8.5;
const LINE_GAP = 3;
const CELL_PAD = 4;
const MAX_SAMPLE_ROWS = 400;

interface FontEntry {
  id: number;
  font: ParsedFont;
  script: FontScript;
  path: string;
  used: Map<number, number>;
}

interface Glyph {
  entry: FontEntry | null;
  gid: number;
  /* advance in 1/1000 em */
  adv: number;
}

interface FontSet {
  entries: FontEntry[];
  regular: FontEntry[];
  bold: FontEntry[];
}

function buildFontSet(fonts: ReportFonts): FontSet {
  const byPath = new Map<string, FontEntry>();
  const entries: FontEntry[] = [];
  const pick = (weight: 400 | 700): FontEntry[] => {
    const out: FontEntry[] = [];

    for (const file of fonts.files.filter(
      (f) =>
        f.weight === weight && f.format !== 'woff2' && f.format !== 'opentype',
    )) {
      let entry = byPath.get(file.path);

      if (!entry) {
        entry = {
          id: entries.length,
          font: parseFont(file.data),
          script: file.script,
          path: file.path,
          used: new Map(),
        };
        byPath.set(file.path, entry);
        entries.push(entry);
      }

      if (!out.includes(entry)) out.push(entry);
    }

    /* a script with only a regular file reuses it for bold */
    return out;
  };
  const regular = pick(400);
  let bold = pick(700);

  if (regular.length === 0) {
    throw new PurePdfError(
      'No TrueType / WOFF font was found for the pure PDF engine (woff2 and CFF fonts cannot be read). Install @fontsource/cairo (it ships .woff files) or set REPORT_FONT_PATH to a .ttf file.',
    );
  }

  /* bold list: for every regular entry without a bold sibling of the same script, keep the regular */
  const scriptsWithBold = new Set(bold.map((b) => b.script));

  bold = [...bold, ...regular.filter((r) => !scriptsWithBold.has(r.script))];

  return { entries, regular, bold };
}

class Fonts {
  constructor(private readonly set: FontSet) {}

  get entries(): FontEntry[] {
    return this.set.entries;
  }

  private choose(
    cp: number,
    bold: boolean,
  ): { entry: FontEntry; gid: number } | null {
    const list = bold ? this.set.bold : this.set.regular;
    const wantArabic = isArabicCode(cp);
    const ordered = [...list].sort((a, b) => {
      const rank = (e: FontEntry): number =>
        e.script === 'all'
          ? 1
          : e.script === (wantArabic ? 'arabic' : 'latin')
            ? 0
            : 2;

      return rank(a) - rank(b);
    });

    for (const entry of ordered) {
      const gid = entry.font.glyphFor(cp);

      if (gid !== 0) return { entry, gid };
    }

    return null;
  }

  glyph(cp: number, bold: boolean): Glyph {
    if (cp < 0x20 || cp === 0x7f || cp === 0xfeff)
      return { entry: null, gid: -1, adv: 0 };

    const found = this.choose(cp === 0xa0 ? 0x20 : cp, bold);

    if (!found) {
      /* a space the font does not map still advances; any other missing glyph is shown as notdef */
      if (cp === 0x20 || cp === 0xa0) return { entry: null, gid: -1, adv: 250 };

      const fallback = (bold ? this.set.bold : this.set.regular)[0];

      return {
        entry: fallback,
        gid: 0,
        adv: Math.round(
          (fallback.font.advance(0) * 1000) / fallback.font.unitsPerEm,
        ),
      };
    }

    found.entry.used.set(found.gid, cp);

    return {
      entry: found.entry,
      gid: found.gid,
      adv: Math.round(
        (found.entry.font.advance(found.gid) * 1000) /
          found.entry.font.unitsPerEm,
      ),
    };
  }

  line(text: string, rtl: boolean, bold: boolean): Glyph[] {
    return visualOrder(text, rtl).map((cp) => this.glyph(cp, bold));
  }
}

function widthOf(glyphs: Glyph[], size: number): number {
  let total = 0;

  for (const g of glyphs) total += g.adv;

  return (total * size) / 1000;
}

/* ------------------------------------------------------------------ */
/* PDF object writer                                                   */
/* ------------------------------------------------------------------ */

class PdfFile {
  private readonly objects: (Buffer | null)[] = [];

  reserve(): number {
    this.objects.push(null);

    return this.objects.length;
  }

  set(num: number, body: Buffer | string): void {
    this.objects[num - 1] =
      typeof body === 'string' ? Buffer.from(body, 'latin1') : body;
  }

  add(body: Buffer | string): number {
    const num = this.reserve();

    this.set(num, body);

    return num;
  }

  stream(dict: string, data: Buffer, compress: boolean): Buffer {
    const payload = compress ? deflateSync(data) : data;
    const head = `<< ${dict}${compress ? ' /Filter /FlateDecode' : ''} /Length ${String(payload.length)} >>\nstream\n`;

    return Buffer.concat([
      Buffer.from(head, 'latin1'),
      payload,
      Buffer.from('\nendstream', 'latin1'),
    ]);
  }

  build(root: number, info: number): Buffer {
    const parts: Buffer[] = [
      Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n', 'latin1'),
    ];
    const offsets: number[] = [];
    let length = parts[0].length;

    this.objects.forEach((body, index) => {
      const data = Buffer.concat([
        Buffer.from(`${String(index + 1)} 0 obj\n`, 'latin1'),
        body ?? Buffer.from('null'),
        Buffer.from('\nendobj\n', 'latin1'),
      ]);

      offsets.push(length);
      parts.push(data);
      length += data.length;
    });

    const xref = [
      `xref\n0 ${String(this.objects.length + 1)}\n`,
      '0000000000 65535 f \n',
    ];

    for (const offset of offsets)
      xref.push(`${String(offset).padStart(10, '0')} 00000 n \n`);

    xref.push(
      `trailer\n<< /Size ${String(this.objects.length + 1)} /Root ${String(root)} 0 R /Info ${String(info)} 0 R >>\nstartxref\n${String(length)}\n%%EOF\n`,
    );
    parts.push(Buffer.from(xref.join(''), 'latin1'));

    return Buffer.concat(parts);
  }
}

function hex16(value: number): string {
  return value.toString(16).padStart(4, '0');
}

function utf16Hex(text: string): string {
  const buf = Buffer.from(text, 'utf16le').swap16();

  return `<FEFF${buf.toString('hex')}>`;
}

function num(value: number): string {
  return (Math.round(value * 100) / 100).toString();
}

/* ------------------------------------------------------------------ */
/* images (logo)                                                       */
/* ------------------------------------------------------------------ */

interface PdfImage {
  width: number;
  height: number;
  /* object number of the image XObject */
  objectNumber: number;
}

function parseDataUri(uri: string): { mime: string; data: Buffer } | null {
  const match =
    /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(uri);

  return match
    ? { mime: match[1].toLowerCase(), data: Buffer.from(match[2], 'base64') }
    : null;
}

function jpegInfo(
  data: Buffer,
): { width: number; height: number; components: number } | null {
  if (data[0] !== 0xff || data[1] !== 0xd8) return null;

  let at = 2;

  while (at + 9 < data.length) {
    if (data[at] !== 0xff) {
      at += 1;
      continue;
    }

    const marker = data[at + 1];

    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return {
        height: data.readUInt16BE(at + 5),
        width: data.readUInt16BE(at + 7),
        components: data[at + 9],
      };
    }

    at += 2 + data.readUInt16BE(at + 2);
  }

  return null;
}

function unfilterPng(
  raw: Buffer,
  width: number,
  height: number,
  bpp: number,
): Buffer {
  const stride = width * bpp;
  const out = Buffer.alloc(stride * height);

  for (let y = 0; y < height; y += 1) {
    const type = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;

    for (let x = 0; x < stride; x += 1) {
      const a = x >= bpp ? out[dst + x - bpp] : 0;
      const b = y > 0 ? out[dst - stride + x] : 0;
      const c = x >= bpp && y > 0 ? out[dst - stride + x - bpp] : 0;
      let value = raw[src + x];

      if (type === 1) value += a;
      else if (type === 2) value += b;
      else if (type === 3) value += (a + b) >> 1;
      else if (type === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);

        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }

      out[dst + x] = value & 0xff;
    }
  }

  return out;
}

function addImage(pdf: PdfFile, uri: string): PdfImage | null {
  const parsed = parseDataUri(uri);

  if (!parsed) return null;

  if (parsed.mime === 'image/jpeg' || parsed.mime === 'image/jpg') {
    const info = jpegInfo(parsed.data);

    if (!info || (info.components !== 1 && info.components !== 3)) return null;

    const space = info.components === 1 ? '/DeviceGray' : '/DeviceRGB';
    const dict = `/Type /XObject /Subtype /Image /Width ${String(info.width)} /Height ${String(info.height)} /ColorSpace ${space} /BitsPerComponent 8 /Filter /DCTDecode /Length ${String(parsed.data.length)}`;
    const body = Buffer.concat([
      Buffer.from(`<< ${dict} >>\nstream\n`, 'latin1'),
      parsed.data,
      Buffer.from('\nendstream', 'latin1'),
    ]);

    return {
      width: info.width,
      height: info.height,
      objectNumber: pdf.add(body),
    };
  }

  if (parsed.mime === 'image/png') {
    const d = parsed.data;

    if (d.length < 33 || d.readUInt32BE(0) !== 0x89504e47) return null;

    const width = d.readUInt32BE(16);
    const height = d.readUInt32BE(20);
    const depth = d[24];
    const colorType = d[25];
    const interlace = d[28];

    if (depth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6))
      return null;

    const chunks: Buffer[] = [];
    let at = 8;

    while (at + 8 <= d.length) {
      const length = d.readUInt32BE(at);
      const type = d.toString('latin1', at + 4, at + 8);

      if (type === 'IDAT') chunks.push(d.subarray(at + 8, at + 8 + length));

      if (type === 'IEND') break;

      at += 12 + length;
    }

    const raw = inflateSync(Buffer.concat(chunks));

    if (colorType === 2) {
      const dict = `/Type /XObject /Subtype /Image /Width ${String(width)} /Height ${String(height)} /ColorSpace /DeviceRGB /BitsPerComponent 8`;
      const rgb = unfilterPng(raw, width, height, 3);

      return {
        width,
        height,
        objectNumber: pdf.add(pdf.stream(dict, rgb, true)),
      };
    }

    const rgba = unfilterPng(raw, width, height, 4);
    const rgb = Buffer.alloc(width * height * 3);
    const alpha = Buffer.alloc(width * height);

    for (let i = 0; i < width * height; i += 1) {
      rgb[i * 3] = rgba[i * 4];
      rgb[i * 3 + 1] = rgba[i * 4 + 1];
      rgb[i * 3 + 2] = rgba[i * 4 + 2];
      alpha[i] = rgba[i * 4 + 3];
    }

    const mask = pdf.add(
      pdf.stream(
        `/Type /XObject /Subtype /Image /Width ${String(width)} /Height ${String(height)} /ColorSpace /DeviceGray /BitsPerComponent 8`,
        alpha,
        true,
      ),
    );
    const dict = `/Type /XObject /Subtype /Image /Width ${String(width)} /Height ${String(height)} /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask ${String(mask)} 0 R`;

    return {
      width,
      height,
      objectNumber: pdf.add(pdf.stream(dict, rgb, true)),
    };
  }

  return null;
}

/* ------------------------------------------------------------------ */
/* page composition                                                    */
/* ------------------------------------------------------------------ */

type Rgb = [number, number, number];

function hexColor(value: string): Rgb {
  const v = safeColor(value).slice(1, 7);

  return [
    parseInt(v.slice(0, 2), 16) / 255,
    parseInt(v.slice(2, 4), 16) / 255,
    parseInt(v.slice(4, 6), 16) / 255,
  ];
}

const BLACK: Rgb = [0.07, 0.07, 0.07];
const GREY: Rgb = [0.35, 0.35, 0.35];

function fill(c: Rgb): string {
  return `${num(c[0])} ${num(c[1])} ${num(c[2])} rg`;
}

function stroke(c: Rgb): string {
  return `${num(c[0])} ${num(c[1])} ${num(c[2])} RG`;
}

class PageOps {
  readonly ops: string[] = [];
  readonly images = new Set<number>();
}

class Composer {
  readonly pages: PageOps[] = [];
  page: PageOps = new PageOps();
  /* distance from the top edge */
  y = MARGIN;

  constructor(
    readonly width: number,
    readonly height: number,
    readonly fonts: Fonts,
    readonly rtl: boolean,
  ) {
    this.pages.push(this.page);
  }

  newPage(): void {
    this.page = new PageOps();
    this.pages.push(this.page);
    this.y = MARGIN;
  }

  pdfY(fromTop: number): number {
    return this.height - fromTop;
  }

  rect(
    x: number,
    top: number,
    w: number,
    h: number,
    mode: 'f' | 'S',
    color: Rgb,
    lineWidth = 0.4,
  ): void {
    const op =
      mode === 'f' ? fill(color) : `${stroke(color)} ${num(lineWidth)} w`;

    this.page.ops.push(
      `${op} ${num(x)} ${num(this.pdfY(top + h))} ${num(w)} ${num(h)} re ${mode}`,
    );
  }

  line(
    x1: number,
    top1: number,
    x2: number,
    top2: number,
    color: Rgb,
    lineWidth: number,
  ): void {
    this.page.ops.push(
      `${stroke(color)} ${num(lineWidth)} w ${num(x1)} ${num(this.pdfY(top1))} m ${num(x2)} ${num(this.pdfY(top2))} l S`,
    );
  }

  glyphs(
    glyphs: Glyph[],
    x: number,
    baseline: number,
    size: number,
    color: Rgb,
  ): void {
    let cursor = x;
    let index = 0;

    while (index < glyphs.length) {
      const g = glyphs[index];

      if (!g.entry || g.gid < 0) {
        cursor += (g.adv * size) / 1000;
        index += 1;
        continue;
      }

      const entry = g.entry;
      let hex = '';
      let advance = 0;

      while (
        index < glyphs.length &&
        glyphs[index].entry === entry &&
        glyphs[index].gid >= 0
      ) {
        hex += hex16(glyphs[index].gid);
        advance += glyphs[index].adv;
        index += 1;
      }

      this.page.ops.push(
        `BT ${fill(color)} /F${String(entry.id)} ${num(size)} Tf ${num(cursor)} ${num(this.pdfY(baseline))} Td <${hex}> Tj ET`,
      );
      cursor += (advance * size) / 1000;
    }
  }

  /* one line of text inside [left, right] with the alignment resolved for the document direction */
  text(
    text: string,
    left: number,
    right: number,
    baseline: number,
    size: number,
    align: 'start' | 'center' | 'end',
    bold: boolean,
    color: Rgb,
  ): number {
    const glyphs = this.fonts.line(text, this.rtl, bold);
    const w = widthOf(glyphs, size);
    const physical =
      align === 'center'
        ? 'center'
        : (align === 'start') === !this.rtl
          ? 'left'
          : 'right';
    const x =
      physical === 'center'
        ? left + (right - left - w) / 2
        : physical === 'left'
          ? left
          : right - w;

    this.glyphs(glyphs, x, baseline, size, color);

    return w;
  }

  measure(text: string, size: number, bold: boolean): number {
    return widthOf(this.fonts.line(text, this.rtl, bold), size);
  }

  /* greedy word wrap of a logical string */
  wrap(text: string, maxWidth: number, size: number, bold: boolean): string[] {
    const out: string[] = [];

    for (const paragraph of text.split(/\r?\n/)) {
      const words = paragraph.split(/\s+/).filter((w) => w !== '');
      let current = '';

      if (words.length === 0) {
        out.push('');
        continue;
      }

      for (const word of words) {
        const candidate = current === '' ? word : `${current} ${word}`;

        if (this.measure(candidate, size, bold) <= maxWidth) {
          current = candidate;
          continue;
        }

        if (current !== '') {
          out.push(current);
          current = '';
        }

        if (this.measure(word, size, bold) <= maxWidth) {
          current = word;
          continue;
        }

        /* a single word wider than the cell: cut it */
        let piece = '';

        for (const ch of Array.from(word)) {
          if (this.measure(piece + ch, size, bold) > maxWidth && piece !== '') {
            out.push(piece);
            piece = ch;
          } else {
            piece += ch;
          }
        }

        current = piece;
      }

      out.push(current);
    }

    return out;
  }
}

function columnWidths(
  composer: Composer,
  columns: PrintColumn[],
  headers: string[],
  sample: string[][],
  available: number,
): number[] {
  const desired = columns.map((_, i) => {
    let w = composer.measure(headers[i], BODY_SIZE, true);

    for (const row of sample)
      w = Math.max(w, composer.measure(row[i], BODY_SIZE, false));

    return w + CELL_PAD * 2 + 2;
  });
  const total = desired.reduce((a, b) => a + b, 0);

  if (total <= available) {
    /* spread the spare width in proportion to the content */
    return desired.map((w) => (w * available) / total);
  }

  const minW = desired.map((w) => Math.min(w, 46));
  const slack = desired.reduce((a, w, i) => a + (w - minW[i]), 0);
  const excess = total - available;

  if (slack <= 0 || excess > slack) {
    return desired.map((w) => (w * available) / total);
  }

  const factor = excess / slack;

  return desired.map((w, i) => w - (w - minW[i]) * factor);
}

export function renderPurePdf(input: PurePdfInput, fonts: ReportFonts): Buffer {
  const { doc, branding, options } = input;
  const lang = doc.lang ?? 'ar';
  const rtl = lang === 'ar';
  const t = LABELS[lang];
  const [pw, ph] = PAPER[input.paper];
  const width = input.landscape ? ph : pw;
  const height = input.landscape ? pw : ph;
  const fontSet = new Fonts(buildFontSet(fonts));
  const c = new Composer(width, height, fontSet, rtl);
  const pdf = new PdfFile();
  const catalog = pdf.reserve();
  const pagesRoot = pdf.reserve();
  const info = pdf.reserve();
  const resources = pdf.reserve();
  const accent = hexColor(branding.accent_color);
  const left = MARGIN;
  const right = width - MARGIN;
  const contentW = right - left;
  const logo = branding.logo_data_uri
    ? addImage(pdf, branding.logo_data_uri)
    : null;

  /* ---------------------------- letterhead --------------------------- */
  const logoSize = 44;
  const startAlign = 'start' as const;

  if (logo) {
    const scale = Math.min(logoSize / logo.width, logoSize / logo.height);
    const w = logo.width * scale;
    const h = logo.height * scale;
    const x = rtl ? right - w : left;

    c.page.images.add(logo.objectNumber);
    c.page.ops.push(
      `q ${num(w)} 0 0 ${num(h)} ${num(x)} ${num(c.pdfY(c.y + h))} cm /Im${String(logo.objectNumber)} Do Q`,
    );
  }

  const textLeft = logo && !rtl ? left + logoSize + 10 : left;
  const textRight = logo && rtl ? right - logoSize - 10 : right;

  c.text(
    branding.org_name,
    textLeft,
    textRight,
    c.y + 13,
    15,
    startAlign,
    true,
    BLACK,
  );

  let headY = c.y + 13;
  const orgLines: string[] = [];

  if (branding.address) orgLines.push(branding.address);
  if (branding.phone) orgLines.push(`${t.phone}: ${branding.phone}`);
  if (branding.email) orgLines.push(`${t.email}: ${branding.email}`);
  if (branding.tax_number) orgLines.push(`${t.tax}: ${branding.tax_number}`);

  for (const line of orgLines) {
    headY += 10.5;
    c.text(line, textLeft, textRight, headY, 8, startAlign, false, GREY);
  }

  c.y = Math.max(c.y + (logo ? logoSize : 0), headY + 6) + 2;
  c.line(left, c.y, right, c.y, accent, 1.6);
  c.y += 16;

  /* ------------------------------ title ------------------------------ */
  for (const line of c.wrap(doc.title, contentW, 15, true)) {
    c.text(line, left, right, c.y + 14, 15, startAlign, true, BLACK);
    c.y += 19;
  }

  if (doc.description) {
    for (const line of c.wrap(doc.description, contentW, 9.5, false)) {
      c.text(
        line,
        left,
        right,
        c.y + 9,
        9.5,
        startAlign,
        false,
        [0.2, 0.2, 0.2],
      );
      c.y += 12.5;
    }
  }

  const filters = (doc.filters ?? []).filter((f) => f.value !== '');

  if (filters.length > 0) {
    c.y += 2;

    const text = filters.map((f) => `${f.label}: ${f.value}`).join('   |   ');

    for (const line of c.wrap(text, contentW, 8.5, false)) {
      c.text(
        line,
        left,
        right,
        c.y + 8,
        8.5,
        startAlign,
        false,
        [0.2, 0.2, 0.2],
      );
      c.y += 11.5;
    }
  }

  c.y += 6;

  /* ------------------------------ table ------------------------------ */
  const columns =
    doc.columns.length > 0 ? doc.columns : [{ key: 'value', label: '' }];
  const headers = columns.map((col) => col.label);
  const cellText = (row: Record<string, PrintCell>): string[] =>
    columns.map((col) =>
      formatCell(row[col.key], col, branding.timezone, lang),
    );
  const sample = doc.rows.slice(0, MAX_SAMPLE_ROWS).map((row) => cellText(row));
  const totalsText = doc.totals
    ? columns.map((col, index) => {
        const raw = doc.totals?.[col.key];

        return raw === undefined || raw === null
          ? index === 0
            ? (doc.totals_label ?? t.totals)
            : ''
          : formatCell(raw, col, branding.timezone, lang);
      })
    : null;

  if (totalsText) sample.push(totalsText);

  const widths = columnWidths(c, columns, headers, sample, contentW);
  const xRight = (i: number): number =>
    right - widths.slice(0, i).reduce((a, b) => a + b, 0);
  const xLeft = (i: number): number =>
    left + widths.slice(0, i).reduce((a, b) => a + b, 0);
  const cellBox = (i: number): [number, number] =>
    rtl ? [xRight(i) - widths[i], xRight(i)] : [xLeft(i), xLeft(i) + widths[i]];
  const lineH = BODY_SIZE + LINE_GAP;
  const limit = height - MARGIN - FOOTER_SPACE;

  const drawHeader = (): void => {
    const wrapped = headers.map((text, i) =>
      c.wrap(text, widths[i] - CELL_PAD * 2, BODY_SIZE, true),
    );
    const h = Math.max(1, ...wrapped.map((w) => w.length)) * lineH + 8;

    columns.forEach((col, i) => {
      const [x1, x2] = cellBox(i);

      c.rect(x1, c.y, x2 - x1, h, 'f', [0.93, 0.93, 0.93]);
      c.rect(x1, c.y, x2 - x1, h, 'S', [0.35, 0.35, 0.35]);
      wrapped[i].forEach((line, n) => {
        c.text(
          line,
          x1 + CELL_PAD,
          x2 - CELL_PAD,
          c.y + 4 + BODY_SIZE + n * lineH,
          BODY_SIZE,
          alignOf(col),
          true,
          BLACK,
        );
      });
    });
    c.y += h;
  };

  const drawRow = (texts: string[], bold: boolean, shade: Rgb | null): void => {
    const wrapped = texts.map((text, i) =>
      c.wrap(text, widths[i] - CELL_PAD * 2, BODY_SIZE, bold),
    );
    const rows = Math.max(1, ...wrapped.map((w) => w.length));
    const h = rows * lineH + 6;

    if (c.y + h > limit) {
      c.newPage();
      drawHeader();
    }

    columns.forEach((col, i) => {
      const [x1, x2] = cellBox(i);

      if (shade) c.rect(x1, c.y, x2 - x1, h, 'f', shade);

      c.rect(x1, c.y, x2 - x1, h, 'S', [0.6, 0.6, 0.6]);
      wrapped[i].forEach((line, n) => {
        c.text(
          line,
          x1 + CELL_PAD,
          x2 - CELL_PAD,
          c.y + 3 + BODY_SIZE + n * lineH - 1,
          BODY_SIZE,
          alignOf(col),
          bold,
          BLACK,
        );
      });
    });
    c.y += h;
  };

  if (c.y + lineH * 3 > limit) c.newPage();

  drawHeader();

  if (doc.rows.length === 0) {
    const h = lineH + 12;

    c.rect(left, c.y, contentW, h, 'S', [0.6, 0.6, 0.6]);
    c.text(
      t.empty,
      left,
      right,
      c.y + 8 + BODY_SIZE,
      BODY_SIZE,
      'center',
      false,
      GREY,
    );
    c.y += h;
  }

  for (const row of doc.rows) drawRow(cellText(row), false, null);

  if (totalsText) drawRow(totalsText, true, [0.96, 0.96, 0.96]);

  /* --------------------------- note / stamp -------------------------- */
  const flow = (text: string, size: number, color: Rgb, bold = false): void => {
    for (const line of c.wrap(text, contentW, size, bold)) {
      if (c.y + size + 4 > limit) c.newPage();

      c.text(line, left, right, c.y + size, size, startAlign, bold, color);
      c.y += size + 4;
    }
  };

  c.y += 8;

  if (doc.note) flow(doc.note, 9, [0.2, 0.2, 0.2]);

  if (doc.stamp) {
    const s = doc.stamp;

    c.y += 4;
    flow(
      lang === 'ar' ? s.certification_phrase_ar : s.certification_phrase,
      8.5,
      BLACK,
      true,
    );
    flow(`${t.serial}: ${s.serial_no}   ${t.code}: ${s.verify_code}`, 8, GREY);
    flow(`${t.verify}: ${s.verify_url}`, 8, GREY);
    flow(`${t.hash}: ${s.content_sha256.slice(0, 32)}`, 8, GREY);
  }

  c.y += 6;

  if (branding.show_printed_by) {
    flow(
      `${t.printed} ${options.printedByName} - ${formatLongDate(options.printedAt, branding.timezone, lang)}`,
      8,
      GREY,
    );
  }

  if (branding.footer_note) flow(branding.footer_note, 8, GREY);

  flow(t.generated, 8, GREY);

  if (options.watermark) flow(options.watermark, 8, [0.65, 0, 0]);

  /* ------------------------ page numbers (footer) --------------------- */
  /* X3: on EVERY page: page n of N, then onsetwayLLC / issue date / "@ year" */
  const total = c.pages.length;
  const pageFooter = buildPageFooter(branding, options.printedAt, lang);

  c.pages.forEach((page, index) => {
    c.page = page;

    const label = `${pageFooter.pageWord} ${String(index + 1)} ${pageFooter.ofWord} ${String(total)}`;
    const base = height - MARGIN;

    c.line(left, base - 44, right, base - 44, [0.6, 0.6, 0.6], 0.5);
    c.text(label, left, right, base - 33, 7, 'center', false, GREY);
    c.text(
      pageFooter.copyright,
      left,
      right,
      base - 22,
      8,
      'center',
      true,
      [0.2, 0.2, 0.2],
    );
    c.text(pageFooter.issued, left, right, base - 11, 8, 'center', false, GREY);
    if (pageFooter.year) {
      c.text(pageFooter.year, left, right, base, 8, 'center', false, GREY);
    }
  });

  /* ------------------------------ fonts ------------------------------- */
  const fontRefs: string[] = [];

  for (const entry of fontSet.entries) {
    const file = pdf.add(
      pdf.stream(
        `/Length1 ${String(entry.font.data.length)}`,
        entry.font.data,
        true,
      ),
    );
    const upm = entry.font.unitsPerEm;
    const scale = (v: number): number => Math.round((v * 1000) / upm);
    const baseName = `RPT${String(entry.id)}+${entry.font.name}`;
    const descriptor = pdf.add(
      `<< /Type /FontDescriptor /FontName /${baseName} /Flags 4 /FontBBox [${entry.font.bbox.map(scale).join(' ')}] /ItalicAngle 0 /Ascent ${String(scale(entry.font.ascent))} /Descent ${String(scale(entry.font.descent))} /CapHeight ${String(scale(entry.font.ascent))} /StemV 80 /FontFile2 ${String(file)} 0 R >>`,
    );
    const gids = [...entry.used.keys()].sort((a, b) => a - b);
    const widthsArray = gids
      .map(
        (gid) => `${String(gid)} [${String(scale(entry.font.advance(gid)))}]`,
      )
      .join(' ');
    const cid = pdf.add(
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${baseName} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${String(descriptor)} 0 R /CIDToGIDMap /Identity /DW 600 /W [${widthsArray}] >>`,
    );
    const entries = gids.map(
      (gid) =>
        `<${hex16(gid)}> <${(entry.used.get(gid) ?? 0).toString(16).padStart(4, '0').slice(-4)}>`,
    );
    const blocks: string[] = [];

    for (let i = 0; i < entries.length; i += 100) {
      const slice = entries.slice(i, i + 100);

      blocks.push(
        `${String(slice.length)} beginbfchar\n${slice.join('\n')}\nendbfchar`,
      );
    }

    const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${blocks.join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`;
    const toUnicode = pdf.add(
      pdf.stream('', Buffer.from(cmap, 'latin1'), true),
    );
    const type0 = pdf.add(
      `<< /Type /Font /Subtype /Type0 /BaseFont /${baseName} /Encoding /Identity-H /DescendantFonts [${String(cid)} 0 R] /ToUnicode ${String(toUnicode)} 0 R >>`,
    );

    fontRefs.push(`/F${String(entry.id)} ${String(type0)} 0 R`);
  }

  const imageRefs = logo
    ? `/XObject << /Im${String(logo.objectNumber)} ${String(logo.objectNumber)} 0 R >>`
    : '';

  pdf.set(resources, `<< /Font << ${fontRefs.join(' ')} >> ${imageRefs} >>`);

  /* ------------------------------ pages ------------------------------- */
  const pageRefs: string[] = [];

  for (const page of c.pages) {
    const content = pdf.add(
      pdf.stream('', Buffer.from(page.ops.join('\n'), 'latin1'), true),
    );
    const pageObject = pdf.add(
      `<< /Type /Page /Parent ${String(pagesRoot)} 0 R /MediaBox [0 0 ${num(width)} ${num(height)}] /Resources ${String(resources)} 0 R /Contents ${String(content)} 0 R >>`,
    );

    pageRefs.push(`${String(pageObject)} 0 R`);
  }

  pdf.set(
    pagesRoot,
    `<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${String(pageRefs.length)} >>`,
  );
  pdf.set(
    catalog,
    `<< /Type /Catalog /Pages ${String(pagesRoot)} 0 R /Lang (${lang}) >>`,
  );
  pdf.set(
    info,
    `<< /Title ${utf16Hex(doc.title)} /Producer (Onset Way RMS) /Creator (Onset Way RMS) >>`,
  );

  return pdf.build(catalog, info);
}

/* what the capabilities endpoint reports about this engine */
export function pureEngineStatus(settings: {
  fontPath?: string;
  fontPackage?: string;
}): { available: boolean; detail: string; font_source: string | null } {
  const fonts = resolveReportFonts(settings);

  if (!fonts) {
    return {
      available: false,
      font_source: null,
      detail:
        'No Arabic font was found. Run: npm i @fontsource/cairo (or set REPORT_FONT_PATH to a .ttf file).',
    };
  }

  try {
    buildFontSet(fonts);

    return {
      available: true,
      font_source: fonts.source,
      detail: `Pure JavaScript PDF engine with the font from ${fonts.source}.`,
    };
  } catch (error) {
    return {
      available: false,
      font_source: fonts.source,
      detail:
        error instanceof Error ? error.message : 'The font cannot be read.',
    };
  }
}
