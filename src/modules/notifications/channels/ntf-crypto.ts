import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';

/*
 * Z2_FIN - push / e-mail channel secrets (FCM service account, APNs .p8 key)
 * are stored encrypted with AES-256-GCM. The key is NTF_SECRET_KEY in .env
 * (16+ characters, hashed to 32 bytes). A value is never returned by the API.
 */
function secretKey(): Buffer | null {
  const raw = process.env.NTF_SECRET_KEY;

  if (!raw || raw.length < 16) return null;

  return createHash('sha256').update(raw).digest();
}

export function canEncryptNtfSecrets(): boolean {
  return secretKey() !== null;
}

export function encryptNtfSecret(plain: string): string {
  const key = secretKey();

  if (!key) throw new Error('NTF_SECRET_KEY is not configured');

  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [
    'v1',
    iv.toString('base64'),
    tag.toString('base64'),
    enc.toString('base64'),
  ].join(':');
}

export function decryptNtfSecret(stored: string): string {
  const key = secretKey();

  if (!key) throw new Error('NTF_SECRET_KEY is not configured');

  const [version, iv, tag, data] = stored.split(':');

  if (version !== 'v1' || !iv || !tag || !data)
    throw new Error('Unknown secret format.');

  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(iv, 'base64'),
  );

  decipher.setAuthTag(Buffer.from(tag, 'base64'));

  return Buffer.concat([
    decipher.update(Buffer.from(data, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}
