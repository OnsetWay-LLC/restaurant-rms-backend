import { deflateRawSync, inflateRawSync } from 'node:zlib';

/*
 * Minimal ZIP container (no dependency): enough for XLSX files.
 * Writer: deflate (method 8) or store (method 0), UTF-8 names, no ZIP64.
 * Reader: reads the central directory, so files written with a data
 * descriptor (Excel, LibreOffice) work too.
 */

export class ZipFormatError extends Error {}

export interface ZipEntry {
  name: string;
  data: Buffer;
}

const CRC_TABLE: Uint32Array = buildCrcTable();

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);

  for (let n = 0; n < 256; n += 1) {
    let c = n;

    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }

    table[n] = c >>> 0;
  }

  return table;
}

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;

  for (let i = 0; i < data.length; i += 1) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }

  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(now: Date): { time: number; date: number } {
  const year = Math.max(1980, now.getUTCFullYear());

  return {
    time:
      (now.getUTCHours() << 11) |
      (now.getUTCMinutes() << 5) |
      Math.floor(now.getUTCSeconds() / 2),
    date:
      ((year - 1980) << 9) | ((now.getUTCMonth() + 1) << 5) | now.getUTCDate(),
  };
}

export function createZip(entries: ZipEntry[], now: Date = new Date()): Buffer {
  if (entries.length > 65535) {
    throw new ZipFormatError('Too many entries for a non-ZIP64 archive.');
  }

  const stamp = dosDateTime(now);
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const deflated = deflateRawSync(entry.data);
    const stored = deflated.length >= entry.data.length;
    const payload = stored ? entry.data : deflated;
    const method = stored ? 0 : 8;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(stamp.time, 12);
    central.writeUInt16LE(stamp.date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    locals.push(local, name, payload);
    centrals.push(central, name);
    offset += local.length + name.length + payload.length;
  }

  const centralBuffer = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuffer, end]);
}

export interface ZipReadLimits {
  maxEntries?: number;
  maxTotalBytes?: number;
}

/* name -> uncompressed content; refuses archives that inflate too much */
export function readZip(
  buffer: Buffer,
  limits: ZipReadLimits = {},
): Map<string, Buffer> {
  const maxEntries = limits.maxEntries ?? 200;
  const maxTotal = limits.maxTotalBytes ?? 100 * 1024 * 1024;

  if (buffer.length < 22) {
    throw new ZipFormatError('The file is too small to be a ZIP archive.');
  }

  let endOffset = -1;
  const lowest = Math.max(0, buffer.length - 22 - 65535);

  for (let i = buffer.length - 22; i >= lowest; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      endOffset = i;
      break;
    }
  }

  if (endOffset < 0) {
    throw new ZipFormatError('ZIP end-of-directory record was not found.');
  }

  const total = buffer.readUInt16LE(endOffset + 10);
  const centralOffset = buffer.readUInt32LE(endOffset + 16);

  if (total > maxEntries) {
    throw new ZipFormatError('The archive has too many entries.');
  }

  const result = new Map<string, Buffer>();
  let cursor = centralOffset;
  let written = 0;

  for (let n = 0; n < total; n += 1) {
    if (
      cursor + 46 > buffer.length ||
      buffer.readUInt32LE(cursor) !== 0x02014b50
    ) {
      throw new ZipFormatError('ZIP central directory is damaged.');
    }

    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer
      .subarray(cursor + 46, cursor + 46 + nameLength)
      .toString('utf8');

    cursor += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith('/')) {
      continue;
    }

    if (
      localOffset + 30 > buffer.length ||
      buffer.readUInt32LE(localOffset) !== 0x04034b50
    ) {
      throw new ZipFormatError('ZIP local header is damaged.');
    }

    const localName = buffer.readUInt16LE(localOffset + 26);
    const localExtra = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localName + localExtra;
    const compressed = buffer.subarray(start, start + compressedSize);
    let data: Buffer;

    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        data = inflateRawSync(compressed, {
          maxOutputLength: Math.max(1, maxTotal - written),
        });
      } catch {
        throw new ZipFormatError('ZIP entry could not be decompressed.');
      }
    } else {
      throw new ZipFormatError(`ZIP method ${method} is not supported.`);
    }

    written += data.length;

    if (written > maxTotal) {
      throw new ZipFormatError('The archive is too large once decompressed.');
    }

    result.set(name, data);
  }

  return result;
}
