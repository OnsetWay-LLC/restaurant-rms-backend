import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import type { WriteStream } from 'node:fs';
import { createDeflateRaw } from 'node:zlib';
import type { DeflateRaw } from 'node:zlib';

/*
 * X1: streaming ZIP writer. Entries are deflated while they are written and the
 * sizes / CRC go into a data descriptor, so a table of any length never sits in
 * memory. No ZIP64: one entry must stay below 4 GiB and the archive too.
 */

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);

  for (let n = 0; n < 256; n += 1) {
    let c = n;

    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }

    table[n] = c >>> 0;
  }

  return table;
})();

export class Crc32 {
  private value = 0xffffffff;

  update(data: Uint8Array): void {
    let c = this.value;

    for (let i = 0; i < data.length; i += 1) {
      c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
    }

    this.value = c;
  }

  digest(): number {
    return (this.value ^ 0xffffffff) >>> 0;
  }
}

interface OpenEntry {
  name: Buffer;
  localOffset: number;
  deflater: DeflateRaw;
  pending: Buffer[];
  crc: Crc32;
  size: number;
  packed: number;
}

const LIMIT = 0xfffffff0;

function dosStamp(now: Date): { time: number; date: number } {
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

export class ZipFileWriter {
  private readonly out: WriteStream;
  private offset = 0;
  private readonly central: Buffer[] = [];
  private entries = 0;
  private current: OpenEntry | null = null;
  private failure: Error | null = null;
  private readonly stamp = dosStamp(new Date());

  constructor(path: string) {
    this.out = createWriteStream(path, { mode: 0o600 });
    this.out.on('error', (error: Error) => {
      this.failure = error;
    });
  }

  private async raw(buffer: Buffer): Promise<void> {
    if (this.failure) {
      throw this.failure;
    }

    this.offset += buffer.length;

    if (this.offset > LIMIT) {
      throw new Error(
        'ZIP_TOO_LARGE: the archive would pass 4 GiB (no ZIP64); export fewer formats or a date range.',
      );
    }

    if (!this.out.write(buffer)) {
      await once(this.out, 'drain');
    }
  }

  async beginEntry(name: string): Promise<void> {
    if (this.current) {
      throw new Error('A ZIP entry is still open.');
    }

    if (this.entries >= 65000) {
      throw new Error('ZIP_TOO_MANY_ENTRIES');
    }

    const nameBuffer = Buffer.from(name, 'utf8');
    const header = Buffer.alloc(30);

    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0808, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(this.stamp.time, 10);
    header.writeUInt16LE(this.stamp.date, 12);
    header.writeUInt16LE(nameBuffer.length, 26);

    const localOffset = this.offset;

    await this.raw(Buffer.concat([header, nameBuffer]));

    const deflater = createDeflateRaw();
    const pending: Buffer[] = [];

    deflater.on('data', (chunk: Buffer) => {
      pending.push(chunk);
    });
    this.current = {
      name: nameBuffer,
      localOffset,
      deflater,
      pending,
      crc: new Crc32(),
      size: 0,
      packed: 0,
    };
  }

  private async drain(entry: OpenEntry): Promise<void> {
    while (entry.pending.length > 0) {
      const chunk = entry.pending.shift();

      if (chunk) {
        entry.packed += chunk.length;
        await this.raw(chunk);
      }
    }
  }

  async write(data: Buffer | string): Promise<void> {
    const entry = this.current;

    if (!entry) {
      throw new Error('No ZIP entry is open.');
    }

    const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;

    if (buffer.length === 0) {
      return;
    }

    entry.crc.update(buffer);
    entry.size += buffer.length;

    if (!entry.deflater.write(buffer)) {
      await once(entry.deflater, 'drain');
    }

    await this.drain(entry);
  }

  /* closes the entry; returns its uncompressed size */
  async endEntry(): Promise<number> {
    const entry = this.current;

    if (!entry) {
      throw new Error('No ZIP entry is open.');
    }

    const ended = once(entry.deflater, 'end');

    entry.deflater.end();
    await ended;
    await this.drain(entry);

    if (entry.size > LIMIT || entry.packed > LIMIT) {
      throw new Error('ZIP_ENTRY_TOO_LARGE: one file passes 4 GiB (no ZIP64).');
    }

    const crc = entry.crc.digest();
    const descriptor = Buffer.alloc(16);

    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(entry.packed, 8);
    descriptor.writeUInt32LE(entry.size, 12);
    await this.raw(descriptor);

    const central = Buffer.alloc(46);

    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0808, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(this.stamp.time, 12);
    central.writeUInt16LE(this.stamp.date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.packed, 20);
    central.writeUInt32LE(entry.size, 24);
    central.writeUInt16LE(entry.name.length, 28);
    central.writeUInt32LE(entry.localOffset, 42);
    this.central.push(central, entry.name);
    this.entries += 1;
    this.current = null;

    return entry.size;
  }

  /* a small whole-file entry */
  async addFile(name: string, data: Buffer | string): Promise<void> {
    await this.beginEntry(name);
    await this.write(data);
    await this.endEntry();
  }

  async finish(): Promise<void> {
    if (this.current) {
      throw new Error('A ZIP entry is still open.');
    }

    const directory = Buffer.concat(this.central);
    const end = Buffer.alloc(22);

    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.entries, 8);
    end.writeUInt16LE(this.entries, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(this.offset, 16);
    await this.raw(directory);
    await this.raw(end);
    await new Promise<void>((resolve, reject) => {
      this.out.once('error', reject);
      this.out.end(() => {
        resolve();
      });
    });
  }

  /* drops the half written file handle (the caller deletes the file) */
  abort(): void {
    this.current?.deflater.destroy();
    this.current = null;
    this.out.destroy();
  }
}
