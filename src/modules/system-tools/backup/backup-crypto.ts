import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

/*
 * AES-256-GCM file encryption for backups at rest (FR-DIO-010).
 * File layout: "RMSENC01" (8) | iv (12) | ciphertext | auth tag (16).
 * Streaming, so a large dump never sits in memory.
 */
const MAGIC = Buffer.from('RMSENC01', 'ascii');
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC.length + IV_LEN;

export const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

/* 64 hex characters, or base64 of exactly 32 bytes */
export function parseKey(raw: string | undefined): Buffer | null {
  if (!raw) {
    return null;
  }

  const text = raw.trim();

  if (/^[0-9a-fA-F]{64}$/.test(text)) {
    return Buffer.from(text, 'hex');
  }

  const bytes = Buffer.from(text, 'base64');

  return bytes.length === 32 ? bytes : null;
}

export async function encryptFile(
  source: string,
  target: string,
  key: Buffer,
): Promise<void> {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const out = createWriteStream(target, { mode: 0o600 });

  out.write(Buffer.concat([MAGIC, iv]));

  const stage = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      callback(null, cipher.update(chunk));
    },
    flush(callback) {
      try {
        this.push(cipher.final());
        this.push(cipher.getAuthTag());
        callback();
      } catch (error) {
        callback(
          error instanceof Error ? error : new Error('encryption failed'),
        );
      }
    },
  });

  await pipeline(createReadStream(source), stage, out);
}

export async function decryptFile(
  source: string,
  target: string,
  key: Buffer,
): Promise<void> {
  const size = (await stat(source)).size;

  if (size < HEADER_LEN + TAG_LEN + 1) {
    throw new Error('encrypted backup is too small');
  }

  const handle = await open(source, 'r');
  const header = Buffer.alloc(HEADER_LEN);
  const tag = Buffer.alloc(TAG_LEN);

  try {
    await handle.read(header, 0, HEADER_LEN, 0);
    await handle.read(tag, 0, TAG_LEN, size - TAG_LEN);
  } finally {
    await handle.close();
  }

  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('not an encrypted backup file');
  }

  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    header.subarray(MAGIC.length),
  );

  decipher.setAuthTag(tag);

  const stage = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      callback(null, decipher.update(chunk));
    },
    flush(callback) {
      try {
        this.push(decipher.final());
        callback();
      } catch {
        callback(new Error('wrong key or the file was changed'));
      }
    },
  });

  await pipeline(
    createReadStream(source, { start: HEADER_LEN, end: size - TAG_LEN - 1 }),
    stage,
    createWriteStream(target, { mode: 0o600 }),
  );
}
