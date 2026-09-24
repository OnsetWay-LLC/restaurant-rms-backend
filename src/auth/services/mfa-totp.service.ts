import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { generateSecret, generateURI, verify } from 'otplib';

@Injectable()
export class MfaTotpService {
  private readonly issuer: string;

  constructor(private readonly configService: ConfigService) {
    this.issuer =
      this.configService.get<string>('MFA_TOTP_ISSUER') ?? 'Onset Way RMS';
  }

  generateSecret(): string {
    return generateSecret();
  }

  generateProvisioningUri(secret: string, label: string): string {
    return generateURI({
      issuer: this.issuer,
      label,
      secret,
    });
  }

  async verifyCode(secret: string, code: string): Promise<boolean> {
    /*
     * Requirement:
     *
     * - 6 digits
     * - 30-second period
     * - Clock drift ±1 period
     */
    const result = await verify({
      secret,
      token: code,
      digits: 6,
      period: 30,
      epochTolerance: 30,
    });

    return result.valid;
  }
}
