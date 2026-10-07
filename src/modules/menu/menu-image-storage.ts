import { UnprocessableEntityException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { ReadStream } from 'node:fs';
import { access, mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import type { UploadedImage } from './menu.types';

/*
 * FR-MNU-012 — item image: JPG, PNG or WEBP up to 5 MB, kept on the
 * server disk (HR_STORAGE_DIR or ./storage, folder menu-images).
 */
export const MAX_MENU_IMAGE_SIZE = 5 * 1024 * 1024;

const ALLOWED: Record<
  string,
  { ext: string; check: (buffer: Buffer) => boolean }
> = {
  'image/png': {
    ext: '.png',
    check: (b) =>
      b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  },
  'image/jpeg': {
    ext: '.jpg',
    check: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  'image/webp': {
    ext: '.webp',
    check: (b) =>
      b.subarray(0, 4).toString('ascii') === 'RIFF' &&
      b.subarray(8, 12).toString('ascii') === 'WEBP',
  },
};

function storageRoot(): string {
  return resolve(process.env.HR_STORAGE_DIR ?? join(process.cwd(), 'storage'));
}

function resolveStored(relativePath: string): string {
  const root = storageRoot();
  const absolutePath = resolve(root, relativePath);
  const fromRoot = relative(root, absolutePath);

  if (fromRoot.startsWith('..') || isAbsolute(fromRoot)) {
    throw new Error('Invalid stored file path.');
  }

  return absolutePath;
}

export async function saveMenuImage(
  file: UploadedImage,
): Promise<{ path: string; mime: string }> {
  if (file.size > MAX_MENU_IMAGE_SIZE) {
    throw new UnprocessableEntityException({
      code: 'IMAGE_TOO_LARGE',
      message: 'The image is larger than 5 MB; compress it and try again.',
    });
  }

  const rule = ALLOWED[file.mimetype];

  if (!rule || !rule.check(file.buffer)) {
    throw new UnprocessableEntityException({
      code: 'IMAGE_TYPE_NOT_ALLOWED',
      message: 'Allowed images: JPG, PNG, WEBP up to 5 MB.',
    });
  }

  const relativePath = join('menu-images', `${randomUUID()}${rule.ext}`);
  const absolutePath = resolveStored(relativePath);

  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, file.buffer);

  return { path: relativePath.split('\\').join('/'), mime: file.mimetype };
}

export async function openMenuImage(
  relativePath: string,
): Promise<ReadStream | null> {
  const absolutePath = resolveStored(relativePath);

  try {
    await access(absolutePath);
  } catch {
    return null;
  }

  return createReadStream(absolutePath);
}

export async function removeMenuImage(
  relativePath: string | null,
): Promise<void> {
  if (!relativePath) return;

  try {
    await unlink(resolveStored(relativePath));
  } catch {
    /* already gone */
  }
}
