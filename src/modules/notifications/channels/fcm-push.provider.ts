import { createSign } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { b64url, errorText, isRecord, parseJson } from './push.types';
import type {
  FcmCredentials,
  PushMessage,
  PushSendResult,
  PushTarget,
} from './push.types';

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const TIMEOUT_MS = 10000;

interface CachedToken {
  token: string;
  expires_at: number;
}

/*
 * Z2_FIN - Firebase Cloud Messaging HTTP v1 over Node fetch (no npm package).
 * The service account JSON signs a short JWT (RS256) that is exchanged for an
 * OAuth2 access token (cached until shortly before it expires). Credentials
 * come from the encrypted channel settings; nothing here reads the database.
 */
@Injectable()
export class FcmPushProvider {
  private readonly tokens = new Map<string, CachedToken>();

  async send(
    credentials: FcmCredentials,
    target: PushTarget,
    message: PushMessage,
    options: { validateOnly?: boolean } = {},
  ): Promise<PushSendResult> {
    let accessToken: string;

    try {
      accessToken = await this.accessToken(credentials);
    } catch (error) {
      return {
        ok: false,
        provider_ref: null,
        invalid_token: false,
        error: `FCM_AUTH_FAILED: ${errorText(error)}`,
        retryable: true,
      };
    }

    const body = {
      validate_only: options.validateOnly === true,
      message: {
        token: target.token,
        notification: { title: message.title, body: message.body },
        data: message.data,
        android: { priority: 'HIGH' },
        apns: { headers: { 'apns-priority': '10' } },
        webpush: { headers: { Urgency: 'high' } },
      },
    };

    try {
      const response = await fetch(
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(credentials.project_id)}/messages:send`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
      );
      const parsed = parseJson(await response.text());

      if (response.ok) {
        const name =
          isRecord(parsed) && typeof parsed.name === 'string'
            ? parsed.name
            : null;

        return {
          ok: true,
          provider_ref: name,
          invalid_token: false,
          error: null,
        };
      }

      return this.failure(response.status, parsed);
    } catch (error) {
      return {
        ok: false,
        provider_ref: null,
        invalid_token: false,
        error: `FCM_NETWORK: ${errorText(error)}`,
        retryable: true,
      };
    }
  }

  /* https://firebase.google.com/docs/reference/fcm/rest/v1/ErrorCode */
  private failure(status: number, parsed: unknown): PushSendResult {
    const error =
      isRecord(parsed) && isRecord(parsed.error) ? parsed.error : null;
    const message =
      error && typeof error.message === 'string'
        ? error.message
        : `HTTP ${status}`;
    const details: unknown[] =
      error && Array.isArray(error.details) ? (error.details as unknown[]) : [];
    const codes = details.flatMap((item) =>
      isRecord(item) && typeof item.errorCode === 'string'
        ? [item.errorCode]
        : [],
    );
    const dead = codes.includes('UNREGISTERED') || status === 404;
    const badToken =
      codes.includes('INVALID_ARGUMENT') &&
      /registration token|token/i.test(message);

    if (dead || badToken) {
      return {
        ok: false,
        provider_ref: null,
        invalid_token: true,
        error: `FCM_TOKEN_INVALID: ${message}`.slice(0, 300),
      };
    }

    if (status === 401 || status === 403) {
      this.tokens.clear();

      return {
        ok: false,
        provider_ref: null,
        invalid_token: false,
        error: `FCM_AUTH_REJECTED: ${message}`.slice(0, 300),
        retryable: true,
      };
    }

    const retryable = status === 429 || status >= 500;

    return {
      ok: false,
      provider_ref: null,
      invalid_token: false,
      error: `FCM_${status}: ${message}`.slice(0, 300),
      retryable,
    };
  }

  private async accessToken(credentials: FcmCredentials): Promise<string> {
    const key = `${credentials.client_email}|${credentials.project_id}`;
    const cached = this.tokens.get(key);

    if (cached && cached.expires_at > Date.now() + 60000) return cached.token;

    const uri = credentials.token_uri ?? DEFAULT_TOKEN_URI;
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(
      JSON.stringify({
        iss: credentials.client_email,
        scope: FCM_SCOPE,
        aud: uri,
        iat: now,
        exp: now + 3600,
      }),
    );
    const unsigned = `${header}.${claims}`;
    const signature = createSign('RSA-SHA256')
      .update(unsigned)
      .sign(credentials.private_key);
    const response = await fetch(uri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${b64url(signature)}`,
      }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const parsed = parseJson(await response.text());

    if (
      !response.ok ||
      !isRecord(parsed) ||
      typeof parsed.access_token !== 'string'
    ) {
      const reason =
        isRecord(parsed) && typeof parsed.error_description === 'string'
          ? parsed.error_description
          : `HTTP ${response.status}`;

      throw new Error(reason);
    }

    const lifetime =
      typeof parsed.expires_in === 'number' ? parsed.expires_in : 3600;

    this.tokens.set(key, {
      token: parsed.access_token,
      expires_at: Date.now() + lifetime * 1000,
    });

    return parsed.access_token;
  }
}
