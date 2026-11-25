import { Injectable, Logger } from '@nestjs/common';

import { newToken } from '../drc.constants';

/*
 * N8_MISC - two more external providers behind interfaces with safe
 * built-in defaults (no network call): customer push notifications
 * (FR-DRC-015) and social login (FR-DRC-002).
 */
export const DRC_PUSH_PROVIDER = Symbol('DRC_PUSH_PROVIDER');
export const DRC_SOCIAL_PROVIDER = Symbol('DRC_SOCIAL_PROVIDER');

/* ---------------------------- push ------------------------------- */

export type PushPlatform = 'ios' | 'android' | 'web';

export interface PushTarget {
  platform: PushPlatform;
  token: string;
}

export interface PushMessage {
  title: string;
  body: string;
  data: Record<string, string>;
}

export interface PushSendResult {
  ok: boolean;
  provider_ref: string | null;
  /* true = the token is dead (uninstalled app): the caller deactivates it */
  invalid_token: boolean;
  error: string | null;
}

export interface CustomerPushProvider {
  readonly name: string;
  send(target: PushTarget, message: PushMessage): Promise<PushSendResult>;
}

/* default: logs a masked line only. A token starting with "invalid_" simulates a dead token */
@Injectable()
export class MockPushProvider implements CustomerPushProvider {
  readonly name = 'mock';
  private readonly logger = new Logger(MockPushProvider.name);

  send(target: PushTarget, message: PushMessage): Promise<PushSendResult> {
    if (target.token.startsWith('invalid_')) {
      return Promise.resolve({
        ok: false,
        provider_ref: null,
        invalid_token: true,
        error: 'token_invalid',
      });
    }

    this.logger.log(
      `[mock push] ${target.platform} ...${target.token.slice(-4)}: ${message.title.slice(0, 40)}; no push service is configured`,
    );

    return Promise.resolve({
      ok: true,
      provider_ref: `mock_${newToken(6)}`,
      invalid_token: false,
      error: null,
    });
  }
}

/* --------------------------- social login ------------------------ */

export const SOCIAL_PROVIDERS = ['google', 'apple', 'facebook'] as const;
export type SocialProviderCode = (typeof SOCIAL_PROVIDERS)[number];

export interface SocialIdentity {
  subject: string;
  email: string | null;
  email_verified: boolean;
  name: string | null;
}

export interface SocialLoginProvider {
  /* verifies the provider-signed token; null = invalid / expired / wrong audience */
  verify(
    provider: SocialProviderCode,
    idToken: string,
  ): Promise<SocialIdentity | null>;
}

/*
 * default (never in production): the token is "mock:<subject>" or
 * "mock:<subject>:<email>:<name>" and nothing is verified. A real adapter
 * must check the signature (JWKS), issuer, audience (client id) and expiry.
 */
@Injectable()
export class MockSocialLoginProvider implements SocialLoginProvider {
  verify(
    _provider: SocialProviderCode,
    idToken: string,
  ): Promise<SocialIdentity | null> {
    if (process.env.NODE_ENV === 'production') return Promise.resolve(null);

    const parts = idToken.split(':');

    if (parts[0] !== 'mock' || !parts[1]) return Promise.resolve(null);

    return Promise.resolve({
      subject: parts[1],
      email: parts[2] ? parts[2].toLowerCase() : null,
      email_verified: Boolean(parts[2]),
      name: parts[3] ?? null,
    });
  }
}
