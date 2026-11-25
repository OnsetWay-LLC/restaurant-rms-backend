import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, extname, join } from 'node:path';

/*
 * T1_REPORTS_IO: the Arabic font that every PDF / HTML report embeds, so the
 * output never depends on the fonts installed on the server.
 *
 * Resolution order (first hit wins, the result is cached):
 *   1. env REPORT_FONT_PATH   : a font file (.ttf .otf .woff .woff2) or a
 *                               folder holding regular / bold files.
 *   2. an npm font package    : env REPORT_FONT_PACKAGE, then
 *                               @fontsource/cairo, @fontsource/noto-naskh-arabic,
 *                               @fontsource/noto-sans-arabic, @fontsource/tajawal,
 *                               @fontsource/amiri, @fontsource/ibm-plex-sans-arabic
 *                               (their `files/` folder, arabic + latin subsets,
 *                               weights 400 / 700).
 *   3. a system font known to hold Arabic glyphs (Windows: Tahoma, Arial,
 *      Segoe UI; Linux: Noto Naskh / Noto Sans Arabic, DejaVu, FreeSerif;
 *      macOS: Arial Unicode).
 * Nothing here needs the network.
 */

export type FontFormat = 'woff2' | 'woff' | 'truetype' | 'opentype';
export type FontScript = 'arabic' | 'latin' | 'all';

export interface FontFile {
  weight: 400 | 700;
  format: FontFormat;
  script: FontScript;
  data: Buffer;
  path: string;
}

export interface ReportFonts {
  /* font-family name used in the generated CSS */
  family: string;
  /* where the font came from: env | package:<name> | system:<path> */
  source: string;
  files: FontFile[];
  /* @font-face rules with the data embedded as base64 */
  css: string;
}

const FAMILY = 'ReportFont';

const ARABIC_RANGE =
  'U+0600-06FF,U+200C-200E,U+2010-2011,U+204F,U+2E41,U+FB50-FDFF,U+FE80-FEFC';
const LATIN_RANGE =
  'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+2000-206F,U+2074,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD';

const DEFAULT_PACKAGES = [
  '@fontsource/cairo',
  '@fontsource/noto-naskh-arabic',
  '@fontsource/noto-sans-arabic',
  '@fontsource/tajawal',
  '@fontsource/amiri',
  '@fontsource/ibm-plex-sans-arabic',
];

const SYSTEM_FONTS: { regular: string; bold: string | null }[] = [
  {
    regular: 'C:\\Windows\\Fonts\\tahoma.ttf',
    bold: 'C:\\Windows\\Fonts\\tahomabd.ttf',
  },
  {
    regular: 'C:\\Windows\\Fonts\\arial.ttf',
    bold: 'C:\\Windows\\Fonts\\arialbd.ttf',
  },
  {
    regular: 'C:\\Windows\\Fonts\\segoeui.ttf',
    bold: 'C:\\Windows\\Fonts\\segoeuib.ttf',
  },
  {
    regular: '/usr/share/fonts/truetype/noto/NotoNaskhArabic-Regular.ttf',
    bold: '/usr/share/fonts/truetype/noto/NotoNaskhArabic-Bold.ttf',
  },
  {
    regular: '/usr/share/fonts/truetype/noto/NotoSansArabic-Regular.ttf',
    bold: '/usr/share/fonts/truetype/noto/NotoSansArabic-Bold.ttf',
  },
  {
    regular: '/usr/share/fonts/opentype/noto/NotoNaskhArabic-Regular.ttf',
    bold: '/usr/share/fonts/opentype/noto/NotoNaskhArabic-Bold.ttf',
  },
  {
    regular: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    bold: '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  },
  {
    regular: '/usr/share/fonts/dejavu/DejaVuSans.ttf',
    bold: '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf',
  },
  {
    regular: '/usr/share/fonts/TTF/DejaVuSans.ttf',
    bold: '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
  },
  {
    regular: '/usr/share/fonts/truetype/freefont/FreeSerif.ttf',
    bold: '/usr/share/fonts/truetype/freefont/FreeSerifBold.ttf',
  },
  { regular: '/Library/Fonts/Arial Unicode.ttf', bold: null },
  {
    regular: '/System/Library/Fonts/Supplemental/Arial.ttf',
    bold: '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
  },
];

let cache: { key: string; value: ReportFonts | null } | null = null;

function formatOf(path: string): FontFormat | null {
  switch (extname(path).toLowerCase()) {
    case '.woff2':
      return 'woff2';
    case '.woff':
      return 'woff';
    case '.ttf':
      return 'truetype';
    case '.otf':
      return 'opentype';
    default:
      return null;
  }
}

function mime(format: FontFormat): string {
  switch (format) {
    case 'woff2':
      return 'font/woff2';
    case 'woff':
      return 'font/woff';
    case 'opentype':
      return 'font/otf';
    default:
      return 'font/ttf';
  }
}

function readFont(
  path: string,
  weight: 400 | 700,
  script: FontScript,
): FontFile | null {
  const format = formatOf(path);

  if (!format || !existsSync(path)) {
    return null;
  }

  try {
    if (!statSync(path).isFile()) {
      return null;
    }

    const data = readFileSync(path);

    return data.length > 1000 ? { weight, format, script, data, path } : null;
  } catch {
    return null;
  }
}

export function buildFontCss(files: FontFile[]): string {
  /* the same file used for regular and bold (no bold available) is embedded once */
  const unique = files.filter(
    (f, index) =>
      files.findIndex((g) => g.path === f.path && g.script === f.script) ===
      index,
  );

  return unique
    .map((f) => {
      const shared = files.some(
        (g) =>
          g.path === f.path && g.script === f.script && g.weight !== f.weight,
      );
      const weight = shared ? '400 700' : String(f.weight);
      const range =
        f.script === 'arabic'
          ? `unicode-range:${ARABIC_RANGE};`
          : f.script === 'latin'
            ? `unicode-range:${LATIN_RANGE};`
            : '';

      return `@font-face{font-family:'${FAMILY}';font-style:normal;font-weight:${weight};font-display:block;src:url(data:${mime(f.format)};base64,${f.data.toString('base64')}) format('${f.format}');${range}}`;
    })
    .join('\n');
}

function fromEnvPath(raw: string): ReportFonts | null {
  const path = raw.trim();

  if (path === '' || !existsSync(path)) {
    return null;
  }

  const files: FontFile[] = [];

  if (statSync(path).isDirectory()) {
    const names = readdirSync(path).filter((n) => formatOf(n) !== null);
    const pick = (bold: boolean): string | undefined =>
      names.find((n) =>
        bold
          ? /bold|bd|700/i.test(n)
          : !/bold|bd|700|italic|light|black/i.test(n),
      );
    const regular = pick(false) ?? names[0];
    const bold = pick(true);

    if (!regular) {
      return null;
    }

    const r = readFont(join(path, regular), 400, 'all');

    if (r) files.push(r);

    const b = bold ? readFont(join(path, bold), 700, 'all') : null;

    if (b) files.push(b);
  } else {
    const r = readFont(path, 400, 'all');

    if (r) files.push(r);

    /* NotoNaskh-Regular.ttf -> NotoNaskh-Bold.ttf next to it */
    const guess = path.replace(/regular/i, 'Bold');
    const b = guess !== path ? readFont(guess, 700, 'all') : null;

    if (b) files.push(b);
  }

  if (files.length === 0) {
    return null;
  }

  return {
    family: FAMILY,
    source: `env:${path}`,
    files: withBoldFallback(files),
    css: '',
  };
}

/* a missing bold weight reuses the regular file so bold text still renders */
function withBoldFallback(files: FontFile[]): FontFile[] {
  const scripts = new Set(files.map((f) => f.script));
  const out = [...files];

  for (const script of scripts) {
    const regular = files.find((f) => f.script === script && f.weight === 400);
    const hasBold = files.some((f) => f.script === script && f.weight === 700);

    if (regular && !hasBold) {
      out.push({ ...regular, weight: 700 });
    }
  }

  return out;
}

function fromPackage(name: string): ReportFonts | null {
  let root: string;

  try {
    const req = createRequire(join(process.cwd(), 'package.json'));

    root = join(req.resolve(`${name}/package.json`), '..');
  } catch {
    return null;
  }

  const dir = join(root, 'files');

  if (!existsSync(dir)) {
    return null;
  }

  const short = basename(name);
  const names = readdirSync(dir);
  const files: FontFile[] = [];

  for (const script of ['arabic', 'latin'] as const) {
    for (const weight of [400, 700] as const) {
      for (const ext of ['woff2', 'woff']) {
        const wanted = `${short}-${script}-${String(weight)}-normal.${ext}`;

        if (names.includes(wanted)) {
          const f = readFont(join(dir, wanted), weight, script);

          if (f) files.push(f);
        }
      }
    }
  }

  /* a package without an arabic subset is no use for this report */
  if (!files.some((f) => f.script === 'arabic')) {
    return null;
  }

  return { family: FAMILY, source: `package:${name}`, files, css: '' };
}

function fromSystem(): ReportFonts | null {
  for (const candidate of SYSTEM_FONTS) {
    const regular = readFont(candidate.regular, 400, 'all');

    if (!regular) {
      continue;
    }

    const files: FontFile[] = [regular];
    const bold = candidate.bold ? readFont(candidate.bold, 700, 'all') : null;

    if (bold) files.push(bold);

    return {
      family: FAMILY,
      source: `system:${candidate.regular}`,
      files: withBoldFallback(files),
      css: '',
    };
  }

  return null;
}

export interface FontSettings {
  fontPath?: string;
  fontPackage?: string;
}

/* the embedded font for reports, or null when nothing with Arabic glyphs was found */
export function resolveReportFonts(
  settings: FontSettings = {},
): ReportFonts | null {
  const key = `${settings.fontPath ?? ''}|${settings.fontPackage ?? ''}`;

  if (cache && cache.key === key) {
    return cache.value;
  }

  let found: ReportFonts | null = null;

  if (settings.fontPath && settings.fontPath.trim() !== '') {
    found = fromEnvPath(settings.fontPath);
  }

  if (!found) {
    const names = [
      settings.fontPackage?.trim() ?? '',
      ...DEFAULT_PACKAGES,
    ].filter((n) => n !== '');

    for (const name of names) {
      found = fromPackage(name);

      if (found) break;
    }
  }

  if (!found) {
    found = fromSystem();
  }

  const value = found ? { ...found, css: buildFontCss(found.files) } : null;

  cache = { key, value };

  return value;
}

/* tests / a changed environment */
export function resetFontCache(): void {
  cache = null;
}

export function fontStatus(settings: FontSettings = {}): {
  available: boolean;
  source: string | null;
  files: string[];
} {
  const fonts = resolveReportFonts(settings);

  return {
    available: fonts !== null,
    source: fonts?.source ?? null,
    files: fonts ? [...new Set(fonts.files.map((f) => f.path))] : [],
  };
}
