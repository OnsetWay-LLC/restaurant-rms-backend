import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';

import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';

import { readFileSync } from 'node:fs';

import { resolve } from 'node:path';

import { isUUID } from 'class-validator';
import type {
  AuthAccessTokenClaims,
  AuthAccessTokenPayload,
  MfaChallengeTokenClaims,
  MfaChallengeTokenPayload,
} from '../auth.types';

export interface GeneratedMfaChallengeToken {
  token: string;
  expires_at: Date;
}
export interface GeneratedAccessToken {
  token: string;
  expires_at: Date;
}

export interface ParsedRefreshToken {
  session_id: string;
}

@Injectable()
export class TokenService {
  private readonly privateKey: string;
  private readonly publicKey: string;

  private readonly accessTokenIssuer: string;
  private readonly accessTokenAudience: string;
  private readonly accessTokenTtlSeconds: number;

  private readonly refreshTokenDays: number;
  private readonly mfaAudience: string;
  private readonly mfaChallengeTtlSeconds: number;

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
  ) {
    const privateKeyPath = this.configService.getOrThrow<string>(
      'JWT_PRIVATE_KEY_PATH',
    );

    const publicKeyPath = this.configService.getOrThrow<string>(
      'JWT_PUBLIC_KEY_PATH',
    );

    /*
     * process.cwd()
     * = root directory للمشروع وقت تشغيل التطبيق.
     *
     * مثال:
     * C:\Users\Onset way\Desktop\Restaurant-backend
     */
    this.privateKey = readFileSync(
      resolve(process.cwd(), privateKeyPath),
      'utf8',
    );

    this.publicKey = readFileSync(
      resolve(process.cwd(), publicKeyPath),
      'utf8',
    );

    this.accessTokenIssuer =
      this.configService.getOrThrow<string>('JWT_ISSUER');

    this.accessTokenAudience =
      this.configService.getOrThrow<string>('JWT_AUDIENCE');

    this.accessTokenTtlSeconds = this.parseDurationToSeconds(
      this.configService.getOrThrow<string>('JWT_ACCESS_EXPIRES_IN'),
    );

    this.refreshTokenDays = Number(
      this.configService.getOrThrow<string>('AUTH_REFRESH_TOKEN_DAYS'),
    );

    if (
      !Number.isInteger(this.refreshTokenDays) ||
      this.refreshTokenDays <= 0
    ) {
      throw new Error('AUTH_REFRESH_TOKEN_DAYS must be a positive integer.');
    }
    this.mfaAudience =
      this.configService.getOrThrow<string>('JWT_MFA_AUDIENCE');

    this.mfaChallengeTtlSeconds = this.parseDurationToSeconds(
      this.configService.getOrThrow<string>('MFA_CHALLENGE_EXPIRES_IN'),
    );
  }

  generateRefreshToken(sessionId: string): string {
    if (!isUUID(sessionId)) {
      throw new Error('Cannot generate refresh token for invalid session ID.');
    }

    /*
     * 32 cryptographically secure random bytes
     * = 256 bits entropy.
     */
    const secret = randomBytes(32).toString('base64url');

    return `${sessionId}.${secret}`;
  }

  parseRefreshToken(refreshToken: string): ParsedRefreshToken | null {
    const separatorIndex = refreshToken.indexOf('.');

    if (separatorIndex <= 0) {
      return null;
    }

    const sessionId = refreshToken.slice(0, separatorIndex);

    const secret = refreshToken.slice(separatorIndex + 1);

    if (!isUUID(sessionId) || secret.length === 0) {
      return null;
    }

    return {
      session_id: sessionId,
    };
  }

  hashRefreshToken(refreshToken: string): string {
    return createHash('sha256').update(refreshToken).digest('hex');
  }

  refreshTokenMatchesHash(refreshToken: string, storedHash: string): boolean {
    /*
     * SHA-256 hex لازم يكون 64 hex characters.
     */
    if (!/^[a-f0-9]{64}$/i.test(storedHash)) {
      return false;
    }

    const incomingHash = this.hashRefreshToken(refreshToken);

    const incomingBuffer = Buffer.from(incomingHash, 'hex');

    const storedBuffer = Buffer.from(storedHash, 'hex');

    return timingSafeEqual(incomingBuffer, storedBuffer);
  }

  async generateAccessToken(
    payload: AuthAccessTokenPayload,
  ): Promise<GeneratedAccessToken> {
    const issuedAt = new Date();

    const expiresAt = new Date(
      issuedAt.getTime() + this.accessTokenTtlSeconds * 1000,
    );

    /*
     * RS256:
     *
     * Private Key → Sign
     */
    const claims: AuthAccessTokenClaims = {
      ...payload,
      jti: randomUUID(),
    };
    const token = await this.jwtService.signAsync(claims, {
      privateKey: this.privateKey,

      algorithm: 'RS256',

      issuer: this.accessTokenIssuer,

      audience: this.accessTokenAudience,

      expiresIn: this.accessTokenTtlSeconds,
    });

    return {
      token,
      expires_at: expiresAt,
    };
  }

  verifyAccessToken(accessToken: string): Promise<AuthAccessTokenClaims> {
    /*
     * RS256:
     *
     * Public Key → Verify
     */
    return this.jwtService.verifyAsync<AuthAccessTokenClaims>(accessToken, {
      publicKey: this.publicKey,

      algorithms: ['RS256'],

      issuer: this.accessTokenIssuer,

      audience: this.accessTokenAudience,
    });
  }

  getRefreshTokenExpiresAt(from: Date = new Date()): Date {
    return new Date(
      from.getTime() + this.refreshTokenDays * 24 * 60 * 60 * 1000,
    );
  }

  private parseDurationToSeconds(value: string): number {
    const normalized = value.trim().toLowerCase();

    const match = /^(\d+)(s|m|h|d)$/.exec(normalized);

    if (!match) {
      throw new Error(
        'JWT_ACCESS_EXPIRES_IN must use a format like 30s, 15m, 1h, or 1d.',
      );
    }

    const amount = Number(match[1]);

    const unit = match[2];

    const multiplierByUnit: Record<string, number> = {
      s: 1,
      m: 60,
      h: 60 * 60,
      d: 24 * 60 * 60,
    };

    return amount * multiplierByUnit[unit];
  }
  async generateMfaChallengeToken(
    payload: Omit<MfaChallengeTokenPayload, 'purpose'>,
  ): Promise<GeneratedMfaChallengeToken> {
    const issuedAt = new Date();

    const expiresAt = new Date(
      issuedAt.getTime() + this.mfaChallengeTtlSeconds * 1000,
    );

    const claims: MfaChallengeTokenClaims = {
      ...payload,

      purpose: 'mfa',

      jti: randomUUID(),
    };

    const token = await this.jwtService.signAsync(claims, {
      privateKey: this.privateKey,

      algorithm: 'RS256',

      issuer: this.accessTokenIssuer,

      audience: this.mfaAudience,

      expiresIn: this.mfaChallengeTtlSeconds,
    });

    return {
      token,
      expires_at: expiresAt,
    };
  }

  async verifyMfaChallengeToken(
    challengeToken: string,
  ): Promise<MfaChallengeTokenClaims> {
    const claims = await this.jwtService.verifyAsync<MfaChallengeTokenClaims>(
      challengeToken,
      {
        publicKey: this.publicKey,

        algorithms: ['RS256'],

        issuer: this.accessTokenIssuer,

        audience: this.mfaAudience,
      },
    );

    if (claims.purpose !== 'mfa') {
      throw new Error('Invalid MFA challenge purpose.');
    }

    return claims;
  }
}
