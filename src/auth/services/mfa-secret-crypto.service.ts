import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

@Injectable()
export class MfaSecretCryptoService {
  private readonly encryptionKey: Buffer;

  constructor(private readonly configService: ConfigService) {
    const encodedKey = this.configService.getOrThrow<string>(
      'MFA_ENCRYPTION_KEY_BASE64',
    );

    const key = Buffer.from(encodedKey, 'base64');

    if (key.length !== 32) {
      throw new Error(
        'MFA_ENCRYPTION_KEY_BASE64 must decode to exactly 32 bytes.',
      );
    }

    this.encryptionKey = key;
  }

  encrypt(secret: string): string {
    const iv = randomBytes(12);

    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);

    const ciphertext = Buffer.concat([
      cipher.update(secret, 'utf8'),
      cipher.final(),
    ]);

    const authTag = cipher.getAuthTag();

    return [
      'v1',
      iv.toString('base64url'),
      authTag.toString('base64url'),
      ciphertext.toString('base64url'),
    ].join('.');
  }

  decrypt(encryptedValue: string): string {
    const parts = encryptedValue.split('.');

    if (parts.length !== 4 || parts[0] !== 'v1') {
      throw new Error('Invalid MFA encrypted secret format.');
    }

    const [, ivPart, tagPart, dataPart] = parts;

    const iv = Buffer.from(ivPart, 'base64url');

    const authTag = Buffer.from(tagPart, 'base64url');

    const ciphertext = Buffer.from(dataPart, 'base64url');

    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, iv);

    decipher.setAuthTag(authTag);

    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);

    return plaintext.toString('utf8');
  }
}
