import {
  X509Certificate,
  createPrivateKey,
  createPublicKey,
  createSign,
  createVerify,
} from 'crypto';
import type { KeyObject } from 'crypto';

const DAY_MS = 86_400_000;

/* pasted keys often arrive with literal \n sequences (copied from a JSON file) or CRLF */
export function normalizePem(value: string): string {
  const text = value.trim();
  const unescaped = text.includes('\n') ? text : text.replace(/\\n/g, '\n');

  return unescaped.replace(/\r\n/g, '\n');
}

export interface CertInfo {
  cert: X509Certificate;
  subject: Record<string, string>;
  issuer: Record<string, string>;
  not_before: Date;
  not_after: Date;
  /* negative when already expired */
  days_left: number;
  /* first 16 hex characters of the SHA-256 fingerprint, enough to recognise the file */
  fingerprint: string;
}

function dn(text: string): Record<string, string> {
  const out: Record<string, string> = {};

  for (const line of text.split('\n')) {
    const at = line.indexOf('=');

    if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }

  return out;
}

/* null when the text is not a readable X.509 certificate */
export function parseCertificate(
  pem: string,
  now: Date = new Date(),
): CertInfo | null {
  try {
    const cert = new X509Certificate(normalizePem(pem));
    const notAfter = new Date(cert.validTo);
    const notBefore = new Date(cert.validFrom);

    if (Number.isNaN(notAfter.getTime()) || Number.isNaN(notBefore.getTime()))
      return null;

    return {
      cert,
      subject: dn(cert.subject),
      issuer: dn(cert.issuer),
      not_before: notBefore,
      not_after: notAfter,
      days_left: Math.floor((notAfter.getTime() - now.getTime()) / DAY_MS),
      fingerprint: cert.fingerprint256
        .replace(/:/g, '')
        .slice(0, 16)
        .toLowerCase(),
    };
  } catch {
    return null;
  }
}

/* the pass type id an Apple pass certificate was issued for (UID, or "Pass Type ID: x" in the CN) */
export function certPassTypeId(info: CertInfo): string | null {
  const uid = info.subject.UID;

  if (uid) return uid;

  const cn = info.subject.CN ?? '';
  const match = /Pass Type ID:\s*(\S+)/.exec(cn);

  return match ? match[1] : null;
}

export type KeyParse =
  | { ok: true; key: KeyObject; type: string }
  | { ok: false; reason: 'invalid' | 'passphrase' };

export function parsePrivateKey(
  pem: string,
  passphrase: string | null,
): KeyParse {
  try {
    const key = createPrivateKey({
      key: normalizePem(pem),
      passphrase: passphrase ?? undefined,
    });

    return { ok: true, key, type: key.asymmetricKeyType ?? 'unknown' };
  } catch (error: unknown) {
    const text =
      error instanceof Error
        ? `${error.message} ${(error as { code?: string }).code ?? ''}`
        : '';

    return {
      ok: false,
      reason: /passphrase|bad decrypt|interrupted or cancelled|CANCELLED/i.test(
        text,
      )
        ? 'passphrase'
        : 'invalid',
    };
  }
}

/* signs a sample with RS256 and checks it with the derived public key */
export function rsaSignAndVerify(key: KeyObject): boolean {
  try {
    const data = 'geo-wallet-readiness';
    const signer = createSign('RSA-SHA256');

    signer.update(data);

    const signature = signer.sign(key);
    const verifier = createVerify('RSA-SHA256');

    verifier.update(data);

    return verifier.verify(createPublicKey(key), signature);
  } catch {
    return false;
  }
}
