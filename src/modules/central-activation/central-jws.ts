import { createPublicKey, verify } from 'crypto';
import type { KeyObject } from 'crypto';

/*
 * Compact JWS with Ed25519 (alg = EdDSA), the format Central uses for
 * licenses and hand-off tokens. This side only ever verifies: it holds the
 * public keys, never a secret key.
 */
export class JwsError extends Error {}

export interface ParsedJws {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  kid: string;
  signingInput: string;
  signature: Buffer;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeJson(part: string): Record<string, unknown> {
  let parsed: unknown;

  try {
    parsed = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    throw new JwsError('jws_malformed');
  }

  if (!isRecord(parsed)) {
    throw new JwsError('jws_malformed');
  }

  return parsed;
}

export function parseJws(token: string, expectedTyp: string): ParsedJws {
  const parts = token.split('.');

  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    throw new JwsError('jws_malformed');
  }

  const [h, p, s] = parts as [string, string, string];

  const header = decodeJson(h);
  const payload = decodeJson(p);

  if (header.alg !== 'EdDSA' || header.typ !== expectedTyp) {
    throw new JwsError('jws_wrong_type');
  }

  if (typeof header.kid !== 'string' || header.kid.length === 0) {
    throw new JwsError('jws_unknown_kid');
  }

  return {
    header,
    payload,
    kid: header.kid,
    signingInput: `${h}.${p}`,
    signature: Buffer.from(s, 'base64url'),
  };
}

/* JWKS entry (kty OKP, crv Ed25519, x = base64url of the 32-byte key). */
export function publicKeyFromX(x: string): KeyObject {
  return createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x },
    format: 'jwk',
  });
}

export function verifyJws(parsed: ParsedJws, key: KeyObject): boolean {
  if (parsed.signature.length !== 64) return false;

  return verify(null, Buffer.from(parsed.signingInput), key, parsed.signature);
}
