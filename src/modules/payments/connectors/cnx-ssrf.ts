import { UnprocessableEntityException } from '@nestjs/common';

/*
 * A connector URL is typed by an admin, but the server is the one calling it:
 * block loopback, private ranges, link-local and cloud metadata hosts, and
 * plain http, unless the owner sets CNX_ALLOW_PRIVATE_HOSTS=true (for an
 * on-premise ERP in the same LAN). Host names are checked as text only: there
 * is no DNS-rebinding protection (see NOTES.md).
 */
const BLOCKED_HOSTS = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata',
  'instance-data',
]);

function isPrivateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);

  if (!m) return false;

  const [a, b] = [Number(m[1]), Number(m[2])];

  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function isPrivateIpv6(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();

  if (!h.includes(':')) return false;

  return (
    h === '::1' ||
    h === '::' ||
    h.startsWith('fc') ||
    h.startsWith('fd') ||
    h.startsWith('fe80') ||
    h.startsWith('::ffff:')
  );
}

export function privateHostsAllowed(): boolean {
  return process.env.CNX_ALLOW_PRIVATE_HOSTS === 'true';
}

export function assertUrlAllowed(rawUrl: string): URL {
  let url: URL;

  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnprocessableEntityException({
      code: 'CNX_URL_INVALID',
      message: 'The URL is not valid.',
    });
  }

  if (url.username || url.password) {
    throw new UnprocessableEntityException({
      code: 'CNX_URL_CREDENTIALS_FORBIDDEN',
      message: 'Put credentials in the connector credentials, not in the URL.',
    });
  }

  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && privateHostsAllowed())
  ) {
    throw new UnprocessableEntityException({
      code: 'CNX_URL_HTTPS_REQUIRED',
      message: 'Only https URLs are allowed.',
    });
  }

  const host = url.hostname.toLowerCase();

  if (
    !privateHostsAllowed() &&
    (BLOCKED_HOSTS.has(host) ||
      host.endsWith('.internal') ||
      host.endsWith('.local') ||
      isPrivateIpv4(host) ||
      isPrivateIpv6(host))
  ) {
    throw new UnprocessableEntityException({
      code: 'CNX_URL_HOST_BLOCKED',
      message:
        'Local and private network addresses are not allowed for connectors.',
    });
  }

  return url;
}
