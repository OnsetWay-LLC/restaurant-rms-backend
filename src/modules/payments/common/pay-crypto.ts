import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';

/*
 * AES-256-GCM (iv.tag.data in base64) with its own key PAY_SECRET_KEY
 * (16+ characters in .env). It protects provider keys, connector
 * credentials and webhook secrets. Values are never returned by the API
 * and never logged.
 */
function secretKey(): Buffer | null {
  const raw = process.env.PAY_SECRET_KEY;

  if (!raw || raw.length < 16) return null;

  return createHash('sha256').update(raw).digest();
}

export function canEncryptSecrets(): boolean {
  return secretKey() !== null;
}

export function encryptSecret(plain: string): string {
  const key = secretKey();

  if (!key) throw new Error('PAY_SECRET_KEY is not configured');

  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [iv, tag, enc].map((b) => b.toString('base64')).join('.');
}

export function decryptSecret(blob: string): string {
  const key = secretKey();

  if (!key) throw new Error('PAY_SECRET_KEY is not configured');

  const [iv, tag, enc] = blob.split('.').map((p) => Buffer.from(p, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', key, iv);

  decipher.setAuthTag(tag);

  return Buffer.concat([decipher.update(enc), decipher.final()]).toString(
    'utf8',
  );
}

export function encryptJson(values: Record<string, string>): string {
  return encryptSecret(JSON.stringify(values));
}

export function decryptJson(blob: string | null): Record<string, string> {
  if (!blob) return {};

  const parsed: unknown = JSON.parse(decryptSecret(blob));

  if (typeof parsed !== 'object' || parsed === null) return {};

  const result: Record<string, string> = {};

  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string') result[key] = value;
  }

  return result;
}

/* "••••ab12": enough to recognise a key, never enough to use it */
export function maskSecret(value: string): string {
  const dots = '••••';

  return value.length >= 12 ? `${dots}${value.slice(-4)}` : dots;
}
