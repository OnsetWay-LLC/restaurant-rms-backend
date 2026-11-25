import { UnprocessableEntityException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import type { UploadedMapFile } from '../map.types';

/*
 * FR-MAP-014 — proof-of-delivery images (photo / signature). Private files:
 * they sit under MAP_STORAGE_DIR (then HR_STORAGE_DIR, then ./storage) and are
 * served only through the authorised download endpoint, never statically.
 */
export const MAX_POD_FILE_SIZE = 5 * 1024 * 1024;

const ALLOWED: Record<string, { ext: string; check: (b: Buffer) => boolean }> =
  {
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
        b.subarray(0, 4).toString('latin1') === 'RIFF' &&
        b.subarray(8, 12).toString('latin1') === 'WEBP',
    },
  };

export function podStorageRoot(): string {
  return resolve(
    process.env.MAP_STORAGE_DIR ??
      process.env.HR_STORAGE_DIR ??
      join(process.cwd(), 'storage'),
  );
}

export function assertPodImage(file: UploadedMapFile): { ext: string } {
  const rule = ALLOWED[file.mimetype];

  if (!rule || !rule.check(file.buffer)) {
    throw new UnprocessableEntityException({
      code: 'MAP_POD_FILE_TYPE',
      message: 'Allowed proof images: PNG, JPG, WEBP up to 5 MB.',
    });
  }

  if (file.size > MAX_POD_FILE_SIZE) {
    throw new UnprocessableEntityException({
      code: 'MAP_POD_FILE_TOO_LARGE',
      message: 'Allowed proof images: PNG, JPG, WEBP up to 5 MB.',
    });
  }

  return { ext: rule.ext };
}

export async function savePodFile(
  file: UploadedMapFile,
): Promise<{ path: string; name: string; mime: string; size: number }> {
  const { ext } = assertPodImage(file);
  const month = new Date().toISOString().slice(0, 7);
  const relativePath = join('map-pod', month, `${randomUUID()}${ext}`);
  const absolutePath = join(podStorageRoot(), relativePath);

  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, file.buffer);

  const original = Buffer.from(file.originalname, 'latin1').toString('utf8');

  return {
    path: relativePath.split('\\').join('/'),
    name: (original || `proof${ext}`).slice(-255),
    mime: file.mimetype,
    size: file.size,
  };
}

export function resolvePodFile(relativePath: string): string {
  const root = podStorageRoot();
  const absolutePath = resolve(root, relativePath);
  const fromRoot = relative(root, absolutePath);

  if (fromRoot.startsWith('..') || isAbsolute(fromRoot)) {
    throw new Error('Invalid stored file path.');
  }

  return absolutePath;
}

export async function removePodFile(
  relativePath: string | null,
): Promise<void> {
  if (!relativePath) return;

  try {
    await unlink(resolvePodFile(relativePath));
  } catch {
    /* already gone */
  }
}
