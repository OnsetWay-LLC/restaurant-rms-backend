import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/*
 * C15: AES-256-GCM for the kiosk device token kept in pos_terminals.
 * Same key and format as the MFA secrets (MFA_ENCRYPTION_KEY_BASE64).
 */
export function keyFromBase64(encoded: string): Buffer {
  const key = Buffer.from(encoded, 'base64');

  if (key.length !== 32) {
    throw new Error(
      'MFA_ENCRYPTION_KEY_BASE64 must decode to exactly 32 bytes.',
    );
  }

  return key;
}

export function encryptToken(key: Buffer, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);

  return [
    'v1',
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    data.toString('base64url'),
  ].join('.');
}

export function decryptToken(key: Buffer, value: string): string {
  const parts = value.split('.');

  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted token format.');
  }

  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(parts[1], 'base64url'),
  );

  decipher.setAuthTag(Buffer.from(parts[2], 'base64url'));

  return Buffer.concat([
    decipher.update(Buffer.from(parts[3], 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}
