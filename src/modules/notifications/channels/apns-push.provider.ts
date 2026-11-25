import { createSign } from 'node:crypto';
import * as http2 from 'node:http2';

import { Injectable } from '@nestjs/common';

import { b64url, errorText, isRecord, parseJson } from './push.types';
import type {
  ApnsCredentials,
  PushMessage,
  PushSendResult,
  PushTarget,
} from './push.types';

const TIMEOUT_MS = 10000;
const PROVIDER_TOKEN_MS = 50 * 60 * 1000;

interface ApnsReply {
  status: number;
  apnsId: string | null;
  body: string;
}

/*
 * Z2_FIN - Apple Push Notification service over HTTP/2 (node:http2, no npm
 * package). Token-based auth: an ES256 JWT signed with the team's .p8 key
 * (kept 50 minutes; Apple accepts a token for at most one hour).
 */
@Injectable()
export class ApnsPushProvider {
  private readonly tokens = new Map<
    string,
    { token: string; issued_at: number }
  >();

  async send(
    credentials: ApnsCredentials,
    target: PushTarget,
    message: PushMessage,
  ): Promise<PushSendResult> {
    let jwt: string;

    try {
      jwt = this.providerToken(credentials);
    } catch (error) {
      return {
        ok: false,
        provider_ref: null,
        invalid_token: false,
        error: `APNS_KEY_INVALID: ${errorText(error)}`,
        retryable: false,
      };
    }

    const origin =
      credentials.environment === 'sandbox'
        ? 'https://api.sandbox.push.apple.com'
        : 'https://api.push.apple.com';
    const payload = JSON.stringify({
      aps: {
        alert: { title: message.title, body: message.body },
        sound: 'default',
      },
      ...message.data,
    });

    try {
      const reply = await this.post(
        origin,
        `/3/device/${encodeURIComponent(target.token)}`,
        {
          authorization: `bearer ${jwt}`,
          'apns-topic': target.app_id ?? credentials.bundle_id,
          'apns-push-type': 'alert',
          'apns-priority': '10',
          'content-type': 'application/json',
        },
        payload,
      );

      if (reply.status === 200) {
        return {
          ok: true,
          provider_ref: reply.apnsId,
          invalid_token: false,
          error: null,
        };
      }

      return this.failure(reply, credentials);
    } catch (error) {
      return {
        ok: false,
        provider_ref: null,
        invalid_token: false,
        error: `APNS_NETWORK: ${errorText(error)}`,
        retryable: true,
      };
    }
  }

  /* https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns */
  private failure(
    reply: ApnsReply,
    credentials: ApnsCredentials,
  ): PushSendResult {
    const parsed = parseJson(reply.body);
    const reason =
      isRecord(parsed) && typeof parsed.reason === 'string'
        ? parsed.reason
        : `HTTP ${reply.status}`;

    if (
      reply.status === 410 ||
      ['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic'].includes(
        reason,
      )
    ) {
      return {
        ok: false,
        provider_ref: null,
        invalid_token: true,
        error: `APNS_TOKEN_INVALID: ${reason}`,
      };
    }

    if (
      reason === 'ExpiredProviderToken' ||
      reason === 'InvalidProviderToken'
    ) {
      this.tokens.delete(`${credentials.team_id}|${credentials.key_id}`);

      return {
        ok: false,
        provider_ref: null,
        invalid_token: false,
        error: `APNS_AUTH_REJECTED: ${reason}`,
        retryable: reason === 'ExpiredProviderToken',
      };
    }

    const retryable = reply.status === 429 || reply.status >= 500;

    return {
      ok: false,
      provider_ref: null,
      invalid_token: false,
      error: `APNS_${reply.status}: ${reason}`.slice(0, 300),
      retryable,
    };
  }

  private providerToken(credentials: ApnsCredentials): string {
    const key = `${credentials.team_id}|${credentials.key_id}`;
    const cached = this.tokens.get(key);

    if (cached && Date.now() - cached.issued_at < PROVIDER_TOKEN_MS)
      return cached.token;

    const issuedAt = Date.now();
    const header = b64url(
      JSON.stringify({ alg: 'ES256', kid: credentials.key_id }),
    );
    const claims = b64url(
      JSON.stringify({
        iss: credentials.team_id,
        iat: Math.floor(issuedAt / 1000),
      }),
    );
    const unsigned = `${header}.${claims}`;
    const signature = createSign('SHA256')
      .update(unsigned)
      .sign({ key: credentials.private_key, dsaEncoding: 'ieee-p1363' });
    const token = `${unsigned}.${b64url(signature)}`;

    this.tokens.set(key, { token, issued_at: issuedAt });

    return token;
  }

  private post(
    origin: string,
    path: string,
    headers: Record<string, string>,
    body: string,
  ): Promise<ApnsReply> {
    return new Promise<ApnsReply>((resolve, reject) => {
      const client = http2.connect(origin);
      const timer = setTimeout(() => {
        client.destroy();
        reject(new Error('APNs request timed out'));
      }, TIMEOUT_MS);
      const done = (action: () => void): void => {
        clearTimeout(timer);
        action();
        client.close();
      };

      client.on('error', (error: Error) => {
        done(() => reject(error));
      });

      const request = client.request({
        ':method': 'POST',
        ':path': path,
        ...headers,
      });
      let status = 0;
      let apnsId: string | null = null;
      let text = '';

      request.setEncoding('utf8');
      request.on('response', (responseHeaders) => {
        status = Number(responseHeaders[':status'] ?? 0);

        const id = responseHeaders['apns-id'];

        apnsId = typeof id === 'string' ? id : null;
      });
      request.on('data', (chunk: string) => {
        text += chunk;
      });
      request.on('end', () => {
        done(() => resolve({ status, apnsId, body: text }));
      });
      request.on('error', (error: Error) => {
        done(() => reject(error));
      });
      request.end(body);
    });
  }
}
