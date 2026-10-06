import { UnprocessableEntityException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import {
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';

import type { UploadedHrFile } from './documents.types';

/*
 * FR-HRM-002 — PDF, JPG, PNG up to 10 MB.
 * Files live on the server disk under HR_STORAGE_DIR (default
 * ./storage). They are never served statically: only through the
 * authorized download endpoint.
 */
export const MAX_HR_FILE_SIZE = 10 * 1024 * 1024;

const ALLOWED: Record<string, { ext: string; magic: number[] }> = {
  'application/pdf': { ext: '.pdf', magic: [0x25, 0x50, 0x44, 0x46] },
  'image/png': { ext: '.png', magic: [0x89, 0x50, 0x4e, 0x47] },
  'image/jpeg': { ext: '.jpg', magic: [0xff, 0xd8, 0xff] },
};

export function storageRoot(): string {
  return resolve(process.env.HR_STORAGE_DIR ?? join(process.cwd(), 'storage'));
}

/*
 * Checks the declared type AND the first bytes of the file.
 */
export function assertAllowedFile(file: UploadedHrFile): { ext: string } {
  const rule = ALLOWED[file.mimetype];
  const looksRight =
    rule !== undefined &&
    rule.magic.every((byte, index) => file.buffer[index] === byte);

  if (!looksRight) {
    throw new UnprocessableEntityException({
      code: 'FILE_TYPE_NOT_ALLOWED',
      message: 'Allowed files: PDF, JPG, PNG up to 10 MB.',
    });
  }

  if (file.size > MAX_HR_FILE_SIZE) {
    throw new UnprocessableEntityException({
      code: 'FILE_TOO_LARGE',
      message: 'Allowed files: PDF, JPG, PNG up to 10 MB.',
    });
  }

  return { ext: rule.ext };
}

export async function saveHrFile(
  folder: string,
  file: UploadedHrFile,
): Promise<{ path: string; name: string; mime: string; size: number }> {
  const { ext } = assertAllowedFile(file);
  const relativePath = join('hr-documents', folder, `${randomUUID()}${ext}`);
  const absolutePath = join(storageRoot(), relativePath);

  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, file.buffer);

  /*
   * Multer (busboy) reads the multipart file name as latin1; turn it
   * back into UTF-8 so Arabic names are kept.
   */
  const original = Buffer.from(file.originalname, 'latin1').toString('utf8');
  const name = extname(original) ? original : `${original || 'document'}${ext}`;

  return {
    path: relativePath.split('\\').join('/'),
    name: name.slice(-255),
    mime: file.mimetype,
    size: file.size,
  };
}

/*
 * Resolves a stored relative path and refuses anything outside the
 * storage root.
 */
export function resolveHrFile(relativePath: string): string {
  const root = storageRoot();
  const absolutePath = resolve(root, relativePath);
  const fromRoot = relative(root, absolutePath);

  if (fromRoot.startsWith('..') || isAbsolute(fromRoot)) {
    throw new Error('Invalid stored file path.');
  }

  return absolutePath;
}

export async function removeHrFile(relativePath: string | null): Promise<void> {
  if (!relativePath) return;

  try {
    await unlink(resolveHrFile(relativePath));
  } catch {
    /* already gone — nothing to do */
  }
}
