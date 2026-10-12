import { UnprocessableEntityException } from '@nestjs/common';

import {
  removePublicFile,
  savePublicFile,
} from '../../common/uploads/public-uploads';

import type { UploadedImage } from './menu.types';

/*
 * FR-MNU-012 — item image: JPG, PNG or WEBP up to 5 MB, saved as is in
 * the public uploads folder (uploads/menu/items). The item keeps the
 * relative path and the API returns `image_url`.
 */
export const MAX_MENU_IMAGE_SIZE = 5 * 1024 * 1024;

const MENU_IMAGE_FOLDER = 'menu/items';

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

/*
 * `folder`: other modules reuse the same checks (RCP spec card photos).
 */
export async function saveMenuImage(
  file: UploadedImage,
  folder: string = MENU_IMAGE_FOLDER,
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

  const path = await savePublicFile(file.buffer, folder, rule.ext);

  return { path, mime: file.mimetype };
}

export async function removeMenuImage(
  relativePath: string | null,
): Promise<void> {
  await removePublicFile(relativePath);
}
