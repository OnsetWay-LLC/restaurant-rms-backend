import { UnprocessableEntityException } from '@nestjs/common';

import {
  removePublicFile,
  savePublicFile,
} from '../../common/uploads/public-uploads';

import type { UploadedImage } from './menu.types';

export type CheckedImageKind = 'png' | 'jpeg' | 'webp';

const EXT: Record<CheckedImageKind, string> = {
  png: '.png',
  jpeg: '.jpg',
  webp: '.webp',
};

/*
 * The type comes from the bytes of the file (magic numbers), never from
 * the extension or the Content-Type the client sent.
 */
export function detectImageKind(buffer: Buffer): CheckedImageKind | null {
  if (
    buffer.length >= 8 &&
    buffer
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'png';
  }

  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return 'jpeg';
  }

  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }

  return null;
}

/*
 * Checks size + real type and saves the file in the public uploads
 * folder (same storage as the item images). Returns the relative path.
 */
export async function saveCheckedImage(
  file: UploadedImage | undefined,
  options: {
    folder: string;
    maxBytes: number;
    allowed: CheckedImageKind[];
  },
): Promise<string> {
  if (!file) {
    throw new UnprocessableEntityException({
      statusCode: 422,
      code: 'IMAGE_REQUIRED',
      message: 'Send the image in the "file" field.',
    });
  }

  if (file.size > options.maxBytes || file.buffer.length > options.maxBytes) {
    throw new UnprocessableEntityException({
      statusCode: 422,
      code: 'IMAGE_TOO_LARGE',
      message: `The image is larger than ${Math.round(
        options.maxBytes / 1024 / 1024,
      )} MB; compress it and try again.`,
      max_bytes: options.maxBytes,
    });
  }

  const kind = detectImageKind(file.buffer);

  if (!kind || !options.allowed.includes(kind)) {
    throw new UnprocessableEntityException({
      statusCode: 422,
      code: 'IMAGE_TYPE_NOT_ALLOWED',
      message: `Allowed images: ${options.allowed
        .map((value) => value.toUpperCase())
        .join(', ')}.`,
    });
  }

  return savePublicFile(file.buffer, options.folder, EXT[kind]);
}

export async function removeCheckedImage(
  relativePath: string | null,
): Promise<void> {
  await removePublicFile(relativePath);
}
