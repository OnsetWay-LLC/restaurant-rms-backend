import type { Request } from 'express';

/*
 * The route pattern of the current request without the /api/v1 prefix and
 * with every :param renamed to :p, e.g. /security/users/:p/roles.
 */
export function normalizedRoutePath(req: Request): string | null {
  const route = (req as unknown as { route?: { path?: unknown } }).route;
  const raw = route?.path;

  if (typeof raw !== 'string') {
    return null;
  }

  return raw
    .replace(/^\/api\/v\d+/, '')
    .replace(/\/:[A-Za-z0-9_]+/g, '/:p')
    .replace(/\/+$/, '');
}

export function normalizeActionPattern(action: string): string {
  return action
    .trim()
    .replace(/\/:[A-Za-z0-9_]+/g, '/:p')
    .replace(/\/+$/, '');
}

export function pathHasPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}
