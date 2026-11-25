import { inflateSync } from 'node:zlib';

/*
 * T1_REPORTS_IO: the minimum of a TrueType reader that the pure-JS PDF
 * engine needs: unicode -> glyph (cmap 4 and 12), advance widths, vertical
 * metrics, and the unwrapping of WOFF 1 files (the format the @fontsource
 * packages ship next to woff2) into a plain sfnt that PDF can embed.
 * CFF ("OTTO") outlines are not supported (PDF needs FontFile3 for them).
 */

export interface ParsedFont {
  /* sfnt bytes with TrueType (glyf) outlines, as embedded in the PDF */
  data: Buffer;
  unitsPerEm: number;
  ascent: number;
  descent: number;
  numGlyphs: number;
  bbox: [number, number, number, number];
  /* glyph id of a code point, 0 when the font has none */
  glyphFor(codePoint: number): number;
  /* advance width in font units */
  advance(glyph: number): number;
  /* PostScript-ish name used in the PDF font descriptor */
  name: string;
}

interface Table {
  offset: number;
  length: number;
}

export class FontFormatError extends Error {}

const WOFF_SIGNATURE = 0x774f4646;

/* WOFF 1 -> sfnt (every table is inflated when compressed) */
export function woffToSfnt(woff: Buffer): Buffer {
  if (woff.length < 44 || woff.readUInt32BE(0) !== WOFF_SIGNATURE) {
    throw new FontFormatError('not a WOFF 1 file');
  }

  const flavor = woff.readUInt32BE(4);
  const numTables = woff.readUInt16BE(12);
  const entries: { tag: Buffer; checksum: number; data: Buffer }[] = [];

  for (let i = 0; i < numTables; i += 1) {
    const at = 44 + i * 20;
    const offset = woff.readUInt32BE(at + 4);
    const compLength = woff.readUInt32BE(at + 8);
    const origLength = woff.readUInt32BE(at + 12);
    const raw = woff.subarray(offset, offset + compLength);

    entries.push({
      tag: Buffer.from(woff.subarray(at, at + 4)),
      checksum: woff.readUInt32BE(at + 16),
      data: compLength < origLength ? inflateSync(raw) : Buffer.from(raw),
    });
  }

  entries.sort((a, b) => a.tag.compare(b.tag));

  const headerSize = 12 + 16 * numTables;
  let cursor = headerSize;
  const offsets = entries.map((e) => {
    const at = cursor;

    cursor += Math.ceil(e.data.length / 4) * 4;

    return at;
  });
  const out = Buffer.alloc(cursor);
  let pow = 1;
  let log = 0;

  while (pow * 2 <= numTables) {
    pow *= 2;
    log += 1;
  }

  out.writeUInt32BE(flavor, 0);
  out.writeUInt16BE(numTables, 4);
  out.writeUInt16BE(pow * 16, 6);
  out.writeUInt16BE(log, 8);
  out.writeUInt16BE(numTables * 16 - pow * 16, 10);
  entries.forEach((e, i) => {
    const at = 12 + i * 16;

    e.tag.copy(out, at);
    out.writeUInt32BE(e.checksum, at + 4);
    out.writeUInt32BE(offsets[i], at + 8);
    out.writeUInt32BE(e.data.length, at + 12);
    e.data.copy(out, offsets[i]);
  });

  return out;
}

function tablesOf(buf: Buffer): Map<string, Table> {
  const tag = buf.toString('latin1', 0, 4);

  if (tag === 'OTTO') {
    throw new FontFormatError(
      'CFF outlines (.otf with PostScript outlines) are not supported by the pure PDF engine; use a TrueType font',
    );
  }

  if (tag === 'ttcf') {
    throw new FontFormatError('font collections (.ttc) are not supported');
  }

  const numTables = buf.readUInt16BE(4);
  const tables = new Map<string, Table>();

  for (let i = 0; i < numTables; i += 1) {
    const at = 12 + i * 16;

    tables.set(buf.toString('latin1', at, at + 4), {
      offset: buf.readUInt32BE(at + 8),
      length: buf.readUInt32BE(at + 12),
    });
  }

  return tables;
}

function buildCmap(buf: Buffer, table: Table): (cp: number) => number {
  const subtables: {
    platform: number;
    encoding: number;
    offset: number;
    format: number;
  }[] = [];
  const count = buf.readUInt16BE(table.offset + 2);

  for (let i = 0; i < count; i += 1) {
    const at = table.offset + 4 + i * 8;
    const offset = table.offset + buf.readUInt32BE(at + 4);

    subtables.push({
      platform: buf.readUInt16BE(at),
      encoding: buf.readUInt16BE(at + 2),
      offset,
      format: buf.readUInt16BE(offset),
    });
  }

  const pick =
    subtables.find(
      (s) => s.format === 12 && s.platform === 3 && s.encoding === 10,
    ) ??
    subtables.find((s) => s.format === 12) ??
    subtables.find(
      (s) => s.format === 4 && s.platform === 3 && s.encoding === 1,
    ) ??
    subtables.find((s) => s.format === 4);

  if (!pick) {
    throw new FontFormatError('the font has no usable unicode cmap');
  }

  if (pick.format === 12) {
    const groups = buf.readUInt32BE(pick.offset + 12);

    return (cp) => {
      let lo = 0;
      let hi = groups - 1;

      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const at = pick.offset + 16 + mid * 12;
        const start = buf.readUInt32BE(at);
        const end = buf.readUInt32BE(at + 4);

        if (cp < start) hi = mid - 1;
        else if (cp > end) lo = mid + 1;
        else return buf.readUInt32BE(at + 8) + (cp - start);
      }

      return 0;
    };
  }

  const segCount = buf.readUInt16BE(pick.offset + 6) / 2;
  const endAt = pick.offset + 14;
  const startAt = endAt + segCount * 2 + 2;
  const deltaAt = startAt + segCount * 2;
  const rangeAt = deltaAt + segCount * 2;

  return (cp) => {
    if (cp > 0xffff) return 0;

    for (let i = 0; i < segCount; i += 1) {
      const end = buf.readUInt16BE(endAt + i * 2);

      if (cp > end) continue;

      const start = buf.readUInt16BE(startAt + i * 2);

      if (cp < start) return 0;

      const delta = buf.readInt16BE(deltaAt + i * 2);
      const rangeOffset = buf.readUInt16BE(rangeAt + i * 2);

      if (rangeOffset === 0) return (cp + delta) & 0xffff;

      const at = rangeAt + i * 2 + rangeOffset + (cp - start) * 2;
      const glyph = buf.readUInt16BE(at);

      return glyph === 0 ? 0 : (glyph + delta) & 0xffff;
    }

    return 0;
  };
}

function nameOf(buf: Buffer, tables: Map<string, Table>): string {
  const table = tables.get('name');

  if (!table) return 'ReportFont';

  try {
    const count = buf.readUInt16BE(table.offset + 2);
    const stringOffset = table.offset + buf.readUInt16BE(table.offset + 4);

    for (let i = 0; i < count; i += 1) {
      const at = table.offset + 6 + i * 12;
      const platform = buf.readUInt16BE(at);
      const nameId = buf.readUInt16BE(at + 6);

      if (nameId !== 6) continue;

      const length = buf.readUInt16BE(at + 8);
      const offset = stringOffset + buf.readUInt16BE(at + 10);
      const raw = buf.subarray(offset, offset + length);
      const text =
        platform === 3 || platform === 0
          ? Buffer.from(raw).swap16().toString('utf16le')
          : raw.toString('latin1');
      const clean = text.replace(/[^A-Za-z0-9-]/g, '');

      if (clean !== '') return clean.slice(0, 60);
    }
  } catch {
    /* fall through to the default */
  }

  return 'ReportFont';
}

/* parse a .ttf, or a .woff (unwrapped first) */
export function parseFont(file: Buffer): ParsedFont {
  const data =
    file.length > 4 && file.readUInt32BE(0) === WOFF_SIGNATURE
      ? woffToSfnt(file)
      : file;
  const tables = tablesOf(data);
  const head = tables.get('head');
  const hhea = tables.get('hhea');
  const maxp = tables.get('maxp');
  const hmtx = tables.get('hmtx');
  const cmap = tables.get('cmap');

  if (!head || !hhea || !maxp || !hmtx || !cmap || !tables.has('glyf')) {
    throw new FontFormatError('the font is missing required TrueType tables');
  }

  const unitsPerEm = data.readUInt16BE(head.offset + 18);
  const bbox: [number, number, number, number] = [
    data.readInt16BE(head.offset + 36),
    data.readInt16BE(head.offset + 38),
    data.readInt16BE(head.offset + 40),
    data.readInt16BE(head.offset + 42),
  ];
  const ascent = data.readInt16BE(hhea.offset + 4);
  const descent = data.readInt16BE(hhea.offset + 6);
  const metrics = data.readUInt16BE(hhea.offset + 34);
  const numGlyphs = data.readUInt16BE(maxp.offset + 4);
  const lookup = buildCmap(data, cmap);
  const widths = new Map<number, number>();
  const glyphs = new Map<number, number>();

  return {
    data,
    unitsPerEm,
    ascent,
    descent,
    numGlyphs,
    bbox,
    name: nameOf(data, tables),
    glyphFor: (cp) => {
      const cached = glyphs.get(cp);

      if (cached !== undefined) return cached;

      const glyph = lookup(cp);

      glyphs.set(cp, glyph);

      return glyph;
    },
    advance: (glyph) => {
      const cached = widths.get(glyph);

      if (cached !== undefined) return cached;

      const index = Math.min(glyph, metrics - 1);
      const value = data.readUInt16BE(hmtx.offset + index * 4);

      widths.set(glyph, value);

      return value;
    },
  };
}
