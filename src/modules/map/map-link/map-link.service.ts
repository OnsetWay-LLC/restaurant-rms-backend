import {
  BadGatewayException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import { lookup as dnsLookup } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

import { parseMapHtml, parseMapUrl } from './map-link.parser';
import type { ParsedPoint } from './map-link.parser';

const MAX_HOPS = 5;
const TOTAL_TIMEOUT_MS = 5000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface ResolvedMapLink {
  latitude: number;
  longitude: number;
  resolved_url: string;
}

/*
 * The hosts a map link may point to (checked on EVERY hop). The host is
 * compared exactly, never with "endsWith" on the raw text.
 */
const GOOGLE_HOST =
  /^(?:www\.|maps\.)?google\.(?:com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/;

export function isAllowedMapUrl(url: URL): boolean {
  if (url.protocol !== 'https:') return false;

  if (url.username || url.password) return false;

  if (url.port && url.port !== '443') return false;

  const host = url.hostname.toLowerCase();

  if (host === 'maps.app.goo.gl') return true;

  if (host === 'goo.gl') return url.pathname.startsWith('/maps');

  if (host === 'consent.google.com') return url.searchParams.has('continue');

  return GOOGLE_HOST.test(host);
}

/* private, loopback, link-local and other non-public addresses */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);

  if (family === 4) {
    const [a, b] = address.split('.').map(Number);

    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }

  if (family === 6) {
    const lower = address.toLowerCase();

    if (lower === '::' || lower === '::1') return true;

    if (lower.startsWith('::ffff:')) {
      return isPrivateAddress(lower.slice('::ffff:'.length));
    }

    return (
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb') ||
      lower.startsWith('ff')
    );
  }

  return true;
}

interface FetchOutcome {
  /* the URL after every redirect */
  finalUrl: URL;
  /* the page, only when it was asked for */
  body: string | null;
}

/*
 * D14: turns a Google Maps link (also the short ones) into a point.
 *
 * SSRF defences: https only, port 443, no user:password, an allow-list of
 * hosts on every hop, the DNS answer is checked and PINNED (a private
 * address is refused, and the connection uses the checked address), at most
 * 5 redirects (followed by hand), 5 seconds for everything, at most 2 MB of
 * body and no cookies.
 */
@Injectable()
export class MapLinkService {
  async resolve(rawUrl: string): Promise<ResolvedMapLink> {
    const start = this.parseAllowed(rawUrl.trim());

    /* a full link already carries the point: no network needed */
    const direct = parseMapUrl(start.toString());

    if (direct.kind === 'point') {
      return this.reply(direct.point, start.toString());
    }

    const deadline = Date.now() + TOTAL_TIMEOUT_MS;
    const first = await this.follow(start, deadline, false);
    const fromFinal = parseMapUrl(first.finalUrl.toString());

    if (fromFinal.kind === 'point') {
      return this.reply(fromFinal.point, first.finalUrl.toString());
    }

    if (fromFinal.kind === 'name-only') {
      /* a name needs a geocoder, not this endpoint */
      throw this.noCoordinates();
    }

    /* last resort: read the page itself */
    const page = await this.follow(first.finalUrl, deadline, true);
    const point = page.body ? parseMapHtml(page.body) : null;

    if (!point) throw this.noCoordinates();

    return this.reply(point, page.finalUrl.toString());
  }

  private reply(point: ParsedPoint, url: string): ResolvedMapLink {
    return {
      latitude: point.latitude,
      longitude: point.longitude,
      resolved_url: url,
    };
  }

  private parseAllowed(text: string): URL {
    let url: URL;

    try {
      url = new URL(text);
    } catch {
      throw this.invalid();
    }

    if (!isAllowedMapUrl(url)) throw this.invalid();

    return url;
  }

  private invalid(): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'MAP_LINK_INVALID',
      message: 'This is not a supported Google Maps link.',
    });
  }

  private noCoordinates(): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'MAP_LINK_NO_COORDINATES',
      message: 'The link has no coordinates (it points to a name).',
    });
  }

  private unreachable(): BadGatewayException {
    return new BadGatewayException({
      code: 'MAP_LINK_UNREACHABLE',
      message: 'The link could not be opened.',
    });
  }

  /* follows redirects by hand, validating every hop */
  private async follow(
    from: URL,
    deadline: number,
    wantBody: boolean,
  ): Promise<FetchOutcome> {
    let current = from;

    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const answer = await this.getOnce(current, deadline, wantBody);

      if (answer.location === null) {
        return { finalUrl: current, body: answer.body };
      }

      let next: URL;

      try {
        next = new URL(answer.location, current);
      } catch {
        throw this.unreachable();
      }

      /* the consent page hides the real target in ?continue= */
      if (next.hostname === 'consent.google.com') {
        const target = next.searchParams.get('continue');

        if (target) {
          try {
            next = new URL(target);
          } catch {
            throw this.unreachable();
          }
        }
      }

      if (!isAllowedMapUrl(next)) throw this.invalid();

      current = next;

      /* an intermediate URL that already has the point stops the walk */
      if (!wantBody && parseMapUrl(current.toString()).kind === 'point') {
        return { finalUrl: current, body: null };
      }
    }

    throw this.unreachable();
  }

  private getOnce(
    url: URL,
    deadline: number,
    wantBody: boolean,
  ): Promise<{ location: string | null; body: string | null }> {
    const remaining = deadline - Date.now();

    if (remaining <= 0) return Promise.reject(this.unreachable());

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;

        settled = true;
        clearTimeout(timer);
        fn();
      };

      const req = httpsRequest(
        {
          protocol: 'https:',
          hostname: url.hostname,
          port: 443,
          path: `${url.pathname}${url.search}`,
          method: 'GET',
          /* no cookies, a plain browser-like agent */
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; RMS-MapLink/1.0)',
            Accept: 'text/html,application/xhtml+xml',
            'Accept-Language': 'en',
          },
          /* resolves, REFUSES private addresses, and pins the connection */
          lookup: (hostname, options, callback) => {
            dnsLookup(hostname, { all: true }, (error, addresses) => {
              const list = addresses ?? [];

              if (error || list.length === 0) {
                callback(error ?? new Error('no address'), '', 0);

                return;
              }

              if (list.some((entry) => isPrivateAddress(entry.address))) {
                callback(new Error('private address refused'), '', 0);

                return;
              }

              const pick = list[0];

              if (options.all) {
                callback(null, [pick]);
              } else {
                callback(null, pick.address, pick.family);
              }
            });
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;

          if (status >= 300 && status < 400) {
            const header = res.headers.location;

            res.resume();

            if (!header) {
              done(() => reject(this.unreachable()));

              return;
            }

            done(() => resolve({ location: header, body: null }));

            return;
          }

          if (status >= 400) {
            res.resume();
            done(() => reject(this.unreachable()));

            return;
          }

          if (!wantBody) {
            res.resume();
            done(() => resolve({ location: null, body: null }));

            return;
          }

          const chunks: Buffer[] = [];
          let size = 0;

          res.on('data', (chunk: Buffer) => {
            size += chunk.length;

            if (size > MAX_BODY_BYTES) {
              req.destroy();
              done(() => reject(this.unreachable()));

              return;
            }

            chunks.push(chunk);
          });
          res.on('end', () =>
            done(() =>
              resolve({
                location: null,
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            ),
          );
          res.on('error', () => done(() => reject(this.unreachable())));
        },
      );

      const timer = setTimeout(() => {
        req.destroy();
        done(() => reject(this.unreachable()));
      }, remaining);

      req.on('error', () => done(() => reject(this.unreachable())));
      req.end();
    });
  }
}
