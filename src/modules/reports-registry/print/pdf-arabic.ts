/*
 * T1_REPORTS_IO: Arabic joining + a compact bidi reorder for the pure-JS PDF
 * engine (the Chromium engine does both natively).
 *
 * shapeArabic(): replaces Arabic letters by their contextual presentation
 * forms (U+FE70..FEFF, U+FB50..) and the lam-alef ligatures; diacritics and
 * bidi marks are dropped (they have no glyph in most report fonts).
 * visualOrder(): turns one logical line into the sequence of code points in
 * visual (left to right) order for a paragraph of the given direction.
 * It covers what reports contain: Arabic words, Latin words, numbers with
 * separators, punctuation and brackets. It is not a full UAX #9 engine
 * (no embeddings / isolates).
 */

/* isolated, final, initial, medial (0 = the form does not exist) */
type Forms = readonly [number, number, number, number];

const FORMS: Record<number, Forms> = {
  0x0621: [0xfe80, 0, 0, 0],
  0x0622: [0xfe81, 0xfe82, 0, 0],
  0x0623: [0xfe83, 0xfe84, 0, 0],
  0x0624: [0xfe85, 0xfe86, 0, 0],
  0x0625: [0xfe87, 0xfe88, 0, 0],
  0x0626: [0xfe89, 0xfe8a, 0xfe8b, 0xfe8c],
  0x0627: [0xfe8d, 0xfe8e, 0, 0],
  0x0628: [0xfe8f, 0xfe90, 0xfe91, 0xfe92],
  0x0629: [0xfe93, 0xfe94, 0, 0],
  0x062a: [0xfe95, 0xfe96, 0xfe97, 0xfe98],
  0x062b: [0xfe99, 0xfe9a, 0xfe9b, 0xfe9c],
  0x062c: [0xfe9d, 0xfe9e, 0xfe9f, 0xfea0],
  0x062d: [0xfea1, 0xfea2, 0xfea3, 0xfea4],
  0x062e: [0xfea5, 0xfea6, 0xfea7, 0xfea8],
  0x062f: [0xfea9, 0xfeaa, 0, 0],
  0x0630: [0xfeab, 0xfeac, 0, 0],
  0x0631: [0xfead, 0xfeae, 0, 0],
  0x0632: [0xfeaf, 0xfeb0, 0, 0],
  0x0633: [0xfeb1, 0xfeb2, 0xfeb3, 0xfeb4],
  0x0634: [0xfeb5, 0xfeb6, 0xfeb7, 0xfeb8],
  0x0635: [0xfeb9, 0xfeba, 0xfebb, 0xfebc],
  0x0636: [0xfebd, 0xfebe, 0xfebf, 0xfec0],
  0x0637: [0xfec1, 0xfec2, 0xfec3, 0xfec4],
  0x0638: [0xfec5, 0xfec6, 0xfec7, 0xfec8],
  0x0639: [0xfec9, 0xfeca, 0xfecb, 0xfecc],
  0x063a: [0xfecd, 0xfece, 0xfecf, 0xfed0],
  0x0640: [0x0640, 0x0640, 0x0640, 0x0640],
  0x0641: [0xfed1, 0xfed2, 0xfed3, 0xfed4],
  0x0642: [0xfed5, 0xfed6, 0xfed7, 0xfed8],
  0x0643: [0xfed9, 0xfeda, 0xfedb, 0xfedc],
  0x0644: [0xfedd, 0xfede, 0xfedf, 0xfee0],
  0x0645: [0xfee1, 0xfee2, 0xfee3, 0xfee4],
  0x0646: [0xfee5, 0xfee6, 0xfee7, 0xfee8],
  0x0647: [0xfee9, 0xfeea, 0xfeeb, 0xfeec],
  0x0648: [0xfeed, 0xfeee, 0, 0],
  0x0649: [0xfeef, 0xfef0, 0, 0],
  0x064a: [0xfef1, 0xfef2, 0xfef3, 0xfef4],
  0x0671: [0xfb50, 0xfb51, 0, 0],
  0x067e: [0xfb56, 0xfb57, 0xfb58, 0xfb59],
  0x0686: [0xfb7a, 0xfb7b, 0xfb7c, 0xfb7d],
  0x0698: [0xfb8a, 0xfb8b, 0, 0],
  0x06a9: [0xfb8e, 0xfb8f, 0xfb90, 0xfb91],
  0x06af: [0xfb92, 0xfb93, 0xfb94, 0xfb95],
  0x06cc: [0xfbfc, 0xfbfd, 0xfbfe, 0xfbff],
};

/* lam + alef ligatures: alef code -> [isolated, final] */
const LAM_ALEF: Record<number, readonly [number, number]> = {
  0x0622: [0xfef5, 0xfef6],
  0x0623: [0xfef7, 0xfef8],
  0x0625: [0xfef9, 0xfefa],
  0x0627: [0xfefb, 0xfefc],
};

const LAM = 0x0644;

function isMark(cp: number): boolean {
  return (
    (cp >= 0x064b && cp <= 0x065f) ||
    cp === 0x0670 ||
    (cp >= 0x06d6 && cp <= 0x06ed) ||
    (cp >= 0x200c && cp <= 0x200f) ||
    cp === 0x061c
  );
}

/* letters this shaper knows (everything else keeps its code point) */
function formsOf(cp: number): Forms | undefined {
  return FORMS[cp];
}

function joinsNext(forms: Forms | undefined): boolean {
  /* a letter joins the following one when it has an initial / medial form */
  return forms !== undefined && forms[2] !== 0;
}

function joinsPrev(forms: Forms | undefined): boolean {
  /* a letter accepts a join from the previous letter when it has a final form */
  return forms !== undefined && forms[1] !== 0;
}

export function isArabicCode(cp: number): boolean {
  return (
    (cp >= 0x0600 &&
      cp <= 0x06ff &&
      !(cp >= 0x0660 && cp <= 0x0669) &&
      !(cp >= 0x06f0 && cp <= 0x06f9)) ||
    (cp >= 0x0750 && cp <= 0x077f) ||
    (cp >= 0xfb50 && cp <= 0xfdff) ||
    (cp >= 0xfe70 && cp <= 0xfeff)
  );
}

/* logical code points -> presentation forms (still in logical order) */
export function shapeArabic(input: number[]): number[] {
  const cps = input.filter((cp) => !isMark(cp));
  const out: number[] = [];

  for (let i = 0; i < cps.length; i += 1) {
    const cp = cps[i];
    const forms = formsOf(cp);

    if (!forms) {
      out.push(cp);
      continue;
    }

    const prevForms = i > 0 ? formsOf(cps[i - 1]) : undefined;
    const prevJoined = joinsNext(prevForms) && joinsPrev(forms);
    const nextCp = i + 1 < cps.length ? cps[i + 1] : 0;

    if (cp === LAM && LAM_ALEF[nextCp]) {
      const ligature = LAM_ALEF[nextCp];

      out.push(prevJoined ? ligature[1] : ligature[0]);
      i += 1;
      continue;
    }

    const nextForms = i + 1 < cps.length ? formsOf(cps[i + 1]) : undefined;
    const nextJoined = joinsNext(forms) && joinsPrev(nextForms);

    if (prevJoined && nextJoined) out.push(forms[3]);
    else if (prevJoined) out.push(forms[1]);
    else if (nextJoined) out.push(forms[2]);
    else out.push(forms[0]);
  }

  return out;
}

/* ------------------------------------------------------------------ */
/* bidi                                                                */
/* ------------------------------------------------------------------ */

type Cls = 'R' | 'L' | 'N' | 'S';

const MIRROR: Record<number, number> = {
  0x28: 0x29,
  0x29: 0x28,
  0x5b: 0x5d,
  0x5d: 0x5b,
  0x7b: 0x7d,
  0x7d: 0x7b,
  0x3c: 0x3e,
  0x3e: 0x3c,
  0xab: 0xbb,
  0xbb: 0xab,
};

function isDigit(cp: number): boolean {
  return (
    (cp >= 0x30 && cp <= 0x39) ||
    (cp >= 0x0660 && cp <= 0x0669) ||
    (cp >= 0x06f0 && cp <= 0x06f9)
  );
}

function isNumberJoiner(cp: number): boolean {
  /* . , : / - + % inside a number stay with it (1,250.500  12:30  2026-11-10  3/4) */
  return (
    cp === 0x2e ||
    cp === 0x2c ||
    cp === 0x3a ||
    cp === 0x2f ||
    cp === 0x2d ||
    cp === 0x2b ||
    cp === 0x66a
  );
}

function classOf(cp: number): Cls {
  if (isArabicCode(cp)) return 'R';
  if (isDigit(cp)) return 'L';
  if (
    (cp >= 0x41 && cp <= 0x5a) ||
    (cp >= 0x61 && cp <= 0x7a) ||
    (cp >= 0xc0 && cp <= 0x24f) ||
    (cp >= 0x370 && cp <= 0x1fff)
  )
    return 'L';
  if (cp === 0x20 || cp === 0x09 || cp === 0xa0) return 'S';

  return 'N';
}

interface Run {
  dir: 'R' | 'L';
  cps: number[];
}

/* logical line -> runs of one direction each */
function runsOf(cps: number[], baseRtl: boolean): Run[] {
  const classes: Cls[] = cps.map((cp) => classOf(cp));

  /* number joiners between two digits are part of the number (left to right) */
  for (let i = 1; i + 1 < cps.length; i += 1) {
    if (
      classes[i] === 'N' &&
      isNumberJoiner(cps[i]) &&
      isDigit(cps[i - 1]) &&
      isDigit(cps[i + 1])
    ) {
      classes[i] = 'L';
    }
  }

  /* a currency / percent sign glued to a number keeps with the number */
  const dirs: ('R' | 'L')[] = [];

  for (let i = 0; i < cps.length; i += 1) {
    const c = classes[i];

    if (c === 'R') dirs.push('R');
    else if (c === 'L') dirs.push('L');
    else {
      let left: 'R' | 'L' | null = null;
      let right: 'R' | 'L' | null = null;

      for (let j = i - 1; j >= 0 && left === null; j -= 1) {
        if (classes[j] === 'R') left = 'R';
        else if (classes[j] === 'L') left = 'L';
      }

      for (let j = i + 1; j < cps.length && right === null; j += 1) {
        if (classes[j] === 'R') right = 'R';
        else if (classes[j] === 'L') right = 'L';
      }

      dirs.push(left !== null && left === right ? left : baseRtl ? 'R' : 'L');
    }
  }

  const runs: Run[] = [];

  cps.forEach((cp, i) => {
    const last = runs[runs.length - 1];

    if (last && last.dir === dirs[i]) last.cps.push(cp);
    else runs.push({ dir: dirs[i], cps: [cp] });
  });

  return runs;
}

/* one logical line -> code points in visual left-to-right order (shaped) */
export function visualOrder(text: string, rtl: boolean): number[] {
  const cps = Array.from(text, (ch) => ch.codePointAt(0) ?? 0).filter(
    (cp) =>
      cp !== 0x200e &&
      cp !== 0x200f &&
      cp !== 0x202a &&
      cp !== 0x202b &&
      cp !== 0x202c,
  );

  if (cps.length === 0) return [];

  const hasArabic = cps.some((cp) => isArabicCode(cp));

  if (!hasArabic && !rtl) {
    return cps;
  }

  const runs = runsOf(cps, rtl);
  const ordered = rtl ? [...runs].reverse() : runs;
  const out: number[] = [];

  for (const run of ordered) {
    if (run.dir === 'L') {
      out.push(...run.cps);
      continue;
    }

    const shaped = shapeArabic(run.cps);

    for (let i = shaped.length - 1; i >= 0; i -= 1) {
      out.push(MIRROR[shaped[i]] ?? shaped[i]);
    }
  }

  return out;
}
