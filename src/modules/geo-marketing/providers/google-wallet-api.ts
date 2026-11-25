import { createSign } from 'crypto';

import { parseObject, str } from '../geo-util';

import { FetchGeoHttpClient } from './geo-http';
import type { GeoHttpClient } from './geo-http';
import { base64Url } from './wallet-providers';
import type { GoogleConfig } from './wallet-providers';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/wallet_object.issuer';
const API = 'https://walletobjects.googleapis.com/walletobjects/v1';
const TIMEOUT_MS = 15_000;

export interface GoogleApiResult {
  ok: boolean;
  status: number;
  /* google's error status text (NOT_FOUND, PERMISSION_DENIED ...) or a local code */
  error_code: string | null;
  message: string | null;
  body: Record<string, unknown> | null;
}

export type GoogleTokenResult =
  | { ok: true; token: string }
  | { ok: false; status: number; error_code: string; message: string };

function errorOf(
  status: number,
  body: Record<string, unknown> | null,
): { code: string; message: string | null } {
  const error =
    body && typeof body.error === 'object' && body.error !== null
      ? (body.error as Record<string, unknown>)
      : null;

  return {
    code:
      (error ? str(error.status) : null) ??
      (body ? str(body.error) : null) ??
      `HTTP_${status}`,
    message:
      (error ? str(error.message) : null) ??
      (body ? str(body.error_description) : null),
  };
}

/*
 * The Google Wallet REST API (OAuth service account, no npm package). Used to
 * PATCH the offer class / pass objects when an offer changes, to set a pass
 * INACTIVE, and by the readiness check (`live`). Nothing here runs until the
 * Google wallet config is complete and enabled.
 */
export class GoogleWalletApi {
  private cached: { token: string; expiresAt: number } | null = null;

  constructor(
    private readonly config: GoogleConfig,
    private readonly http: GeoHttpClient = new FetchGeoHttpClient(),
  ) {}

  /* the signed assertion exchanged for an access token (RS256) */
  signAssertion(now: Date = new Date()): string {
    const iat = Math.floor(now.getTime() / 1000);
    const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64Url(
      JSON.stringify({
        iss: this.config.service_account_email,
        scope: SCOPE,
        aud: TOKEN_URL,
        iat,
        exp: iat + 3600,
      }),
    );
    const signer = createSign('RSA-SHA256');

    signer.update(`${header}.${claims}`);

    return `${header}.${claims}.${signer.sign(this.config.private_key_pem).toString('base64url')}`;
  }

  async accessToken(): Promise<GoogleTokenResult> {
    if (this.cached && this.cached.expiresAt > Date.now() + 60_000) {
      return { ok: true, token: this.cached.token };
    }

    let assertion: string;

    try {
      assertion = this.signAssertion();
    } catch {
      return {
        ok: false,
        status: 0,
        error_code: 'GOOGLE_KEY_UNUSABLE',
        message: 'The private key could not sign.',
      };
    }

    try {
      const response = await this.http.request({
        url: TOKEN_URL,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${encodeURIComponent(assertion)}`,
        timeout_ms: TIMEOUT_MS,
      });
      const body = parseObject(response.body);
      const token = body ? str(body.access_token) : null;

      if (response.status >= 200 && response.status < 300 && token) {
        const seconds =
          body && typeof body.expires_in === 'number' ? body.expires_in : 3000;

        this.cached = { token, expiresAt: Date.now() + seconds * 1000 };

        return { ok: true, token };
      }

      const err = errorOf(response.status, body);

      return {
        ok: false,
        status: response.status,
        error_code: err.code,
        message: err.message ?? 'Google refused the service account.',
      };
    } catch (error: unknown) {
      const aborted = error instanceof Error && error.name === 'AbortError';

      return {
        ok: false,
        status: 0,
        error_code: aborted ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK_ERROR',
        message: 'Google could not be reached.',
      };
    }
  }

  private async call(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    payload?: Record<string, unknown>,
  ): Promise<GoogleApiResult> {
    const token = await this.accessToken();

    if (!token.ok) {
      return {
        ok: false,
        status: token.status,
        error_code: token.error_code,
        message: token.message,
        body: null,
      };
    }

    try {
      const response = await this.http.request({
        url: `${API}${path}`,
        method,
        headers: {
          Authorization: `Bearer ${token.token}`,
          'Content-Type': 'application/json',
        },
        body: payload ? JSON.stringify(payload) : undefined,
        timeout_ms: TIMEOUT_MS,
      });
      const body = parseObject(response.body);
      const ok = response.status >= 200 && response.status < 300;
      const err = ok
        ? { code: null, message: null }
        : errorOf(response.status, body);

      return {
        ok,
        status: response.status,
        error_code: err.code,
        message: err.message,
        body,
      };
    } catch (error: unknown) {
      const aborted = error instanceof Error && error.name === 'AbortError';

      return {
        ok: false,
        status: 0,
        error_code: aborted ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK_ERROR',
        message: 'Google could not be reached.',
        body: null,
      };
    }
  }

  patchObject(
    id: string,
    payload: Record<string, unknown>,
  ): Promise<GoogleApiResult> {
    return this.call(
      'PATCH',
      `/offerObject/${encodeURIComponent(id)}`,
      payload,
    );
  }

  patchClass(
    id: string,
    payload: Record<string, unknown>,
  ): Promise<GoogleApiResult> {
    return this.call('PATCH', `/offerClass/${encodeURIComponent(id)}`, payload);
  }

  insertClass(payload: Record<string, unknown>): Promise<GoogleApiResult> {
    return this.call('POST', '/offerClass', payload);
  }

  /* PATCH the class; when Google does not know it yet (404) create it */
  async upsertClass(
    id: string,
    payload: Record<string, unknown>,
  ): Promise<GoogleApiResult> {
    const patched = await this.patchClass(id, payload);

    if (patched.status !== 404) return patched;

    return this.insertClass(payload);
  }

  /* readiness: does this service account have access to the issuer */
  listClasses(issuerId: string): Promise<GoogleApiResult> {
    return this.call(
      'GET',
      `/offerClass?issuerId=${encodeURIComponent(issuerId)}&maxResults=1`,
    );
  }
}
