import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { UnprocessableEntityException } from '@nestjs/common';

import {
  removePublicFile,
  savePublicFile,
} from '../../common/uploads/public-uploads';

import type { UploadedImage } from './menu.types';

/*
 * E11 — item image editor, server side.
 *  - the ORIGINAL (<= 15 MB; PNG, JPEG, WebP or HEIC) is kept in ./storage
 *    (private: it is only served by an endpoint that needs mnu.item.update);
 *  - the shown image gets WebP variants thumb 400 / card 800 / full 1600,
 *    never enlarged, with the transparency kept and the EXIF removed.
 * The variants need the `sharp` package. Without it the image is saved as it
 * was sent (no variants), so nothing breaks before `npm i sharp` is run.
 */
export const MAX_ORIGINAL_SIZE = 15 * 1024 * 1024;
export const MAX_EDIT_BYTES = 2048;

const VARIANT_WIDTHS = [
  ['thumb', 400],
  ['card', 800],
  ['full', 1600],
] as const;

type VariantName = (typeof VARIANT_WIDTHS)[number][0];

export type StoredVariants = Partial<
  Record<VariantName, { path: string; width: number; height: number }>
>;

export interface ProcessedDisplay {
  width: number | null;
  height: number | null;
  variants: StoredVariants | null;
}

interface SharpInstance {
  rotate(): SharpInstance;
  resize(options: {
    width: number;
    withoutEnlargement: boolean;
  }): SharpInstance;
  webp(options: { quality: number }): SharpInstance;
  metadata(): Promise<{ width?: number; height?: number }>;
  toBuffer(options: {
    resolveWithObject: true;
  }): Promise<{ data: Buffer; info: { width: number; height: number } }>;
}

type SharpFactory = (input: Buffer) => SharpInstance;

let sharpCache: SharpFactory | null | undefined;

async function loadSharp(): Promise<SharpFactory | null> {
  if (sharpCache !== undefined) return sharpCache;

  try {
    const name: string = 'sharp';
    const mod = (await import(name)) as {
      default?: SharpFactory;
    } & SharpFactory;

    sharpCache = mod.default ?? mod;
  } catch {
    sharpCache = null;
  }

  return sharpCache;
}

const MENU_FOLDER = 'menu/items';
const ORIGINALS_FOLDER = 'menu/originals';

function privateRoot(): string {
  return join(process.cwd(), 'storage');
}

function resolvePrivate(relativePath: string): string {
  const root = privateRoot();
  const absolute = resolve(root, relativePath);
  const fromRoot = relative(root, absolute);

  if (fromRoot.startsWith('..') || isAbsolute(fromRoot)) {
    throw new Error('Invalid private file path.');
  }

  return absolute;
}

function originalKind(buffer: Buffer): { ext: string; mime: string } | null {
  if (
    buffer.length >= 8 &&
    buffer
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { ext: '.png', mime: 'image/png' };
  }

  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }

  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: '.webp', mime: 'image/webp' };
  }

  if (
    buffer.length >= 12 &&
    buffer.subarray(4, 8).toString('ascii') === 'ftyp' &&
    ['heic', 'heix', 'hevc', 'heim', 'heis', 'mif1', 'msf1'].includes(
      buffer.subarray(8, 12).toString('ascii'),
    )
  ) {
    return { ext: '.heic', mime: 'image/heic' };
  }

  return null;
}

/* the original goes to the private folder; returns its relative path + mime */
export async function saveOriginal(
  file: UploadedImage,
): Promise<{ path: string; mime: string }> {
  if (file.size > MAX_ORIGINAL_SIZE || file.buffer.length > MAX_ORIGINAL_SIZE) {
    throw new UnprocessableEntityException({
      code: 'IMAGE_TOO_LARGE',
      message: 'The original image is larger than 15 MB.',
    });
  }

  const kind = originalKind(file.buffer);

  if (!kind) {
    throw new UnprocessableEntityException({
      code: 'IMAGE_TYPE_NOT_ALLOWED',
      message: 'Allowed originals: PNG, JPEG, WebP, HEIC.',
    });
  }

  const path = `${ORIGINALS_FOLDER}/${randomUUID()}${kind.ext}`;
  const absolute = resolvePrivate(path);

  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, file.buffer);

  return { path, mime: kind.mime };
}

export async function readOriginal(path: string): Promise<Buffer | null> {
  try {
    return await readFile(resolvePrivate(path));
  } catch {
    return null;
  }
}

export async function removeOriginal(path: string | null): Promise<void> {
  if (!path) return;

  try {
    await unlink(resolvePrivate(path));
  } catch {
    /* already gone */
  }
}

/* WebP variants of the shown image; never enlarged */
export async function makeVariants(buffer: Buffer): Promise<ProcessedDisplay> {
  const sharp = await loadSharp();

  if (!sharp) return { width: null, height: null, variants: null };

  const meta = await sharp(buffer).rotate().metadata();
  const sourceWidth = meta.width ?? 0;

  if (sourceWidth <= 0) return { width: null, height: null, variants: null };

  const variants: StoredVariants = {};
  let reachedSource = false;

  for (const [name, target] of VARIANT_WIDTHS) {
    if (reachedSource) break;

    if (sourceWidth <= target) reachedSource = true;

    /* the first size that is not smaller than the source uses the source width */
    const { data, info } = await sharp(buffer)
      .rotate()
      .resize({
        width: Math.min(target, sourceWidth),
        withoutEnlargement: true,
      })
      .webp({ quality: 82 })
      .toBuffer({ resolveWithObject: true });
    const path = await savePublicFile(data, MENU_FOLDER, '.webp');

    variants[name] = { path, width: info.width, height: info.height };
  }

  const shown = variants.full ?? variants.card ?? variants.thumb ?? null;

  return {
    width: shown?.width ?? sourceWidth,
    height: shown?.height ?? meta.height ?? null,
    variants,
  };
}

export async function removeVariants(
  variants: StoredVariants | null | undefined,
): Promise<void> {
  if (!variants) return;

  for (const entry of Object.values(variants)) {
    await removePublicFile(entry?.path ?? null);
  }
}

/* `edit` arrives as a JSON string in the multipart body; <= 2 KB */
export function parseEdit(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null || raw === '') return null;

  if (typeof raw !== 'string') {
    throw new UnprocessableEntityException({
      code: 'EDIT_INVALID',
      message: '"edit" must be a JSON text.',
    });
  }

  if (Buffer.byteLength(raw, 'utf8') > MAX_EDIT_BYTES) {
    throw new UnprocessableEntityException({
      code: 'EDIT_TOO_LARGE',
      message: 'The edit data is larger than 2 KB.',
    });
  }

  let value: unknown;

  try {
    value = JSON.parse(raw);
  } catch {
    throw new UnprocessableEntityException({
      code: 'EDIT_INVALID',
      message: '"edit" is not valid JSON.',
    });
  }

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new UnprocessableEntityException({
      code: 'EDIT_INVALID',
      message: '"edit" must be a JSON object.',
    });
  }

  return value as Record<string, unknown>;
}
