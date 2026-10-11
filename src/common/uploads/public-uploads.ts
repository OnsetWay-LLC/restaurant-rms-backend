import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

/*
 * Public uploads (menu images now, other modules later): the file sits
 * in ./uploads on the server, the database keeps only the relative
 * path (e.g. "menu/items/<uuid>.webp") and the API returns the link
 * "/uploads/menu/items/<uuid>.webp" (the frontend adds the API host).
 *
 * Never put private files here (HR documents stay in ./storage):
 * everything under this folder is served without a token.
 */
export const PUBLIC_UPLOADS_PREFIX = '/uploads/';

export function publicUploadsRoot(): string {
  return join(process.cwd(), 'uploads');
}

export function publicUploadsBaseUrl(): string {
  return PUBLIC_UPLOADS_PREFIX;
}

export function publicUrl(relativePath: string | null): string | null {
  return relativePath ? `${PUBLIC_UPLOADS_PREFIX}${relativePath}` : null;
}

function resolvePublic(relativePath: string): string {
  const root = publicUploadsRoot();
  const absolutePath = resolve(root, relativePath);
  const fromRoot = relative(root, absolutePath);

  if (fromRoot.startsWith('..') || isAbsolute(fromRoot)) {
    throw new Error('Invalid public file path.');
  }

  return absolutePath;
}

/*
 * Saves the file as is under <folder>/<uuid><ext>. Returns the
 * relative path.
 */
export async function savePublicFile(
  buffer: Buffer,
  folder: string,
  ext: string,
): Promise<string> {
  const relativePath = `${folder.replace(/^\/+|\/+$/g, '')}/${randomUUID()}${ext}`;
  const absolutePath = resolvePublic(relativePath);

  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, buffer);

  return relativePath;
}

export async function removePublicFile(
  relativePath: string | null,
): Promise<void> {
  if (!relativePath) return;

  try {
    await unlink(resolvePublic(relativePath));
  } catch {
    /* already gone, or an old path outside the public folder */
  }
}
