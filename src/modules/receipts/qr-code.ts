/*
 * X5 - a small QR code encoder (ISO 18004, byte mode, error correction L or M,
 * versions 1-40) so the printed receipt carries the e-invoice QR as an inline
 * SVG: no npm package, no network, no image file. Pure functions.
 * The algorithm is the usual one (data codewords -> Reed-Solomon blocks ->
 * interleave -> function patterns -> zigzag placement -> best of 8 masks ->
 * format / version bits).
 */
export type QrLevel = 'L' | 'M';

/* index = version (0 is unused) */
const ECC_PER_BLOCK: Record<QrLevel, number[]> = {
  L: [
    -1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30,
    28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
    30, 30, 30,
  ],
  M: [
    -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26,
    26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
    28, 28, 28,
  ],
};

const NUM_BLOCKS: Record<QrLevel, number[]> = {
  L: [
    -1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10,
    12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25,
  ],
  M: [
    -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17,
    17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
  ],
};

const FORMAT_BITS: Record<QrLevel, number> = { L: 1, M: 0 };

export class QrTooLongError extends Error {}

function rawDataModules(ver: number): number {
  let result = (16 * ver + 128) * ver + 64;

  if (ver >= 2) {
    const numAlign = Math.floor(ver / 7) + 2;

    result -= (25 * numAlign - 10) * numAlign - 55;

    if (ver >= 7) result -= 36;
  }

  return result;
}

function dataCodewords(ver: number, level: QrLevel): number {
  return (
    Math.floor(rawDataModules(ver) / 8) -
    ECC_PER_BLOCK[level][ver] * NUM_BLOCKS[level][ver]
  );
}

function gfMultiply(x: number, y: number): number {
  let z = 0;

  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }

  return z;
}

function rsDivisor(degree: number): number[] {
  const result: number[] = [];

  for (let i = 0; i < degree - 1; i += 1) result.push(0);

  result.push(1);

  let root = 1;

  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < result.length; j += 1) {
      result[j] = gfMultiply(result[j], root);

      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }

    root = gfMultiply(root, 0x02);
  }

  return result;
}

function rsRemainder(data: number[], divisor: number[]): number[] {
  const result: number[] = divisor.map(() => 0);

  for (const b of data) {
    const factor = b ^ (result.shift() ?? 0);

    result.push(0);
    divisor.forEach((coef, i) => {
      result[i] ^= gfMultiply(coef, factor);
    });
  }

  return result;
}

function alignmentPositions(ver: number): number[] {
  if (ver === 1) return [];

  const numAlign = Math.floor(ver / 7) + 2;
  const step =
    ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (numAlign * 2 - 2)) * 2;
  const result: number[] = [6];
  const size = ver * 4 + 17;

  for (let pos = size - 7; result.length < numAlign; pos -= step)
    result.splice(1, 0, pos);

  return result;
}

function utf8Bytes(text: string): number[] {
  return [...Buffer.from(text, 'utf8')];
}

function appendBits(bits: number[], value: number, length: number): void {
  for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
}

function interleave(data: number[], ver: number, level: QrLevel): number[] {
  const numBlocks = NUM_BLOCKS[level][ver];
  const blockEccLen = ECC_PER_BLOCK[level][ver];
  const rawCodewords = Math.floor(rawDataModules(ver) / 8);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);
  const blocks: number[][] = [];
  const divisor = rsDivisor(blockEccLen);

  for (let i = 0, k = 0; i < numBlocks; i += 1) {
    const dat = data.slice(
      k,
      k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1),
    );

    k += dat.length;

    const ecc = rsRemainder(dat, divisor);

    if (i < numShortBlocks) dat.push(0);

    blocks.push(dat.concat(ecc));
  }

  const result: number[] = [];

  for (let i = 0; i < blocks[0].length; i += 1) {
    blocks.forEach((block, j) => {
      if (i !== shortBlockLen - blockEccLen || j >= numShortBlocks)
        result.push(block[i]);
    });
  }

  return result;
}

class Matrix {
  readonly size: number;
  readonly modules: boolean[][];
  readonly isFunction: boolean[][];

  constructor(
    readonly ver: number,
    readonly level: QrLevel,
    codewords: number[],
  ) {
    this.size = ver * 4 + 17;
    this.modules = Array.from({ length: this.size }, () =>
      new Array<boolean>(this.size).fill(false),
    );
    this.isFunction = Array.from({ length: this.size }, () =>
      new Array<boolean>(this.size).fill(false),
    );
    this.drawFunctionPatterns();
    this.drawCodewords(codewords);

    let best = 0;
    let bestPenalty = Number.POSITIVE_INFINITY;

    for (let mask = 0; mask < 8; mask += 1) {
      this.applyMask(mask);
      this.drawFormatBits(mask);

      const penalty = this.penalty();

      if (penalty < bestPenalty) {
        best = mask;
        bestPenalty = penalty;
      }

      this.applyMask(mask);
    }

    this.applyMask(best);
    this.drawFormatBits(best);
  }

  private set(x: number, y: number, dark: boolean): void {
    this.modules[y][x] = dark;
    this.isFunction[y][x] = true;
  }

  private drawFunctionPatterns(): void {
    const { size } = this;

    for (let i = 0; i < size; i += 1) {
      this.set(6, i, i % 2 === 0);
      this.set(i, 6, i % 2 === 0);
    }

    this.drawFinder(3, 3);
    this.drawFinder(size - 4, 3);
    this.drawFinder(3, size - 4);

    const align = alignmentPositions(this.ver);
    const n = align.length;

    for (let i = 0; i < n; i += 1) {
      for (let j = 0; j < n; j += 1) {
        if (
          (i === 0 && j === 0) ||
          (i === 0 && j === n - 1) ||
          (i === n - 1 && j === 0)
        )
          continue;

        this.drawAlignment(align[i], align[j]);
      }
    }

    this.drawFormatBits(0);
    this.drawVersion();
  }

  private drawFinder(x: number, y: number): void {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const xx = x + dx;
        const yy = y + dy;

        if (xx >= 0 && xx < this.size && yy >= 0 && yy < this.size) {
          this.set(xx, yy, dist !== 2 && dist !== 4);
        }
      }
    }
  }

  private drawAlignment(x: number, y: number): void {
    for (let dy = -2; dy <= 2; dy += 1) {
      for (let dx = -2; dx <= 2; dx += 1) {
        this.set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }

  private drawFormatBits(mask: number): void {
    const data = (FORMAT_BITS[this.level] << 3) | mask;
    let rem = data;

    for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);

    const bits = ((data << 10) | rem) ^ 0x5412;
    const bit = (i: number): boolean => ((bits >>> i) & 1) !== 0;
    const { size } = this;

    for (let i = 0; i <= 5; i += 1) this.set(8, i, bit(i));

    this.set(8, 7, bit(6));
    this.set(8, 8, bit(7));
    this.set(7, 8, bit(8));

    for (let i = 9; i < 15; i += 1) this.set(14 - i, 8, bit(i));

    for (let i = 0; i < 8; i += 1) this.set(size - 1 - i, 8, bit(i));

    for (let i = 8; i < 15; i += 1) this.set(8, size - 15 + i, bit(i));

    this.set(8, size - 8, true);
  }

  private drawVersion(): void {
    if (this.ver < 7) return;

    let rem = this.ver;

    for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);

    const bits = (this.ver << 12) | rem;

    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = this.size - 11 + (i % 3);
      const b = Math.floor(i / 3);

      this.set(a, b, dark);
      this.set(b, a, dark);
    }
  }

  private drawCodewords(data: number[]): void {
    const { size } = this;
    let i = 0;

    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;

      for (let vert = 0; vert < size; vert += 1) {
        for (let j = 0; j < 2; j += 1) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? size - 1 - vert : vert;

          if (!this.isFunction[y][x] && i < data.length * 8) {
            this.modules[y][x] = ((data[i >>> 3] >>> (7 - (i & 7))) & 1) !== 0;
            i += 1;
          }
        }
      }
    }
  }

  private applyMask(mask: number): void {
    for (let y = 0; y < this.size; y += 1) {
      for (let x = 0; x < this.size; x += 1) {
        let invert = false;

        switch (mask) {
          case 0:
            invert = (x + y) % 2 === 0;
            break;
          case 1:
            invert = y % 2 === 0;
            break;
          case 2:
            invert = x % 3 === 0;
            break;
          case 3:
            invert = (x + y) % 3 === 0;
            break;
          case 4:
            invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
            break;
          case 5:
            invert = ((x * y) % 2) + ((x * y) % 3) === 0;
            break;
          case 6:
            invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
            break;
          default:
            invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
        }

        if (invert && !this.isFunction[y][x])
          this.modules[y][x] = !this.modules[y][x];
      }
    }
  }

  /* rules 1 (runs), 2 (2x2 blocks), 3 (finder-like) and 4 (balance) of the standard */
  private penalty(): number {
    const { size, modules } = this;
    let result = 0;

    for (let pass = 0; pass < 2; pass += 1) {
      for (let a = 0; a < size; a += 1) {
        let run = 1;
        let history = 0;

        for (let b = 0; b < size; b += 1) {
          const cur = pass === 0 ? modules[a][b] : modules[b][a];

          if (b > 0) {
            const prev = pass === 0 ? modules[a][b - 1] : modules[b - 1][a];

            if (cur === prev) {
              run += 1;

              if (run === 5) result += 3;
              else if (run > 5) result += 1;
            } else {
              run = 1;
            }
          }

          history = ((history << 1) | (cur ? 1 : 0)) & 0x7ff;

          /* 1011101 with four light modules on one side */
          if (b >= 10 && (history === 0x5d0 || history === 0x05d)) result += 40;
        }
      }
    }

    for (let y = 0; y < size - 1; y += 1) {
      for (let x = 0; x < size - 1; x += 1) {
        const c = modules[y][x];

        if (
          c === modules[y][x + 1] &&
          c === modules[y + 1][x] &&
          c === modules[y + 1][x + 1]
        )
          result += 3;
      }
    }

    let dark = 0;

    for (const row of modules) for (const m of row) if (m) dark += 1;

    const total = size * size;
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;

    return result + Math.max(0, k) * 10;
  }
}

/* the dark modules of the code, row by row (no quiet zone) */
export function qrMatrix(text: string, level: QrLevel = 'M'): boolean[][] {
  const bytes = utf8Bytes(text);
  let ver = 1;

  for (; ver <= 40; ver += 1) {
    const bitsNeeded = 4 + (ver <= 9 ? 8 : 16) + bytes.length * 8;

    if (bitsNeeded <= dataCodewords(ver, level) * 8) break;
  }

  if (ver > 40) throw new QrTooLongError('The QR payload is too long.');

  const bits: number[] = [];

  appendBits(bits, 0x4, 4);
  appendBits(bits, bytes.length, ver <= 9 ? 8 : 16);

  for (const b of bytes) appendBits(bits, b, 8);

  const capacityBits = dataCodewords(ver, level) * 8;

  appendBits(bits, 0, Math.min(4, capacityBits - bits.length));
  appendBits(bits, 0, (8 - (bits.length % 8)) % 8);

  const data: number[] = [];

  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;

    for (let j = 0; j < 8; j += 1) v = (v << 1) | bits[i + j];

    data.push(v);
  }

  for (
    let pad = 0xec;
    data.length < dataCodewords(ver, level);
    pad ^= 0xec ^ 0x11
  )
    data.push(pad);

  return new Matrix(ver, level, interleave(data, ver, level)).modules;
}

/*
 * An inline SVG (one <path>, horizontal runs) with a quiet zone of 2
 * modules. `sizeMm` is the printed side length; the SVG scales.
 */
export function qrSvg(
  text: string,
  sizeMm: number,
  level: QrLevel = 'M',
): string {
  const modules = qrMatrix(text, level);
  const quiet = 2;
  const size = modules.length + quiet * 2;
  let d = '';

  modules.forEach((row, y) => {
    let x = 0;

    while (x < row.length) {
      if (!row[x]) {
        x += 1;
        continue;
      }

      let end = x;

      while (end < row.length && row[end]) end += 1;

      d += `M${String(x + quiet)} ${String(y + quiet)}h${String(end - x)}v1h-${String(end - x)}z`;
      x = end;
    }
  });

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${String(size)} ${String(size)}" ` +
    `width="${String(sizeMm)}mm" height="${String(sizeMm)}mm" shape-rendering="crispEdges" role="img">` +
    `<rect width="${String(size)}" height="${String(size)}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`
  );
}
