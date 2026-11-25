/*
 * Z2_FIN - real push delivery (FCM / APNs) behind one interface. The shapes
 * are the same as the customer push provider of the direct channels module
 * (CustomerPushProvider), so one dispatcher serves both.
 */
export type PushPlatform = 'ios' | 'android' | 'web';
export type PushProviderCode = 'fcm' | 'apns';

export interface PushTarget {
  platform: PushPlatform;
  token: string;
  /* default: ios -> apns, android / web -> fcm. An iOS app that uses Firebase sends "fcm". */
  provider?: PushProviderCode;
  /* APNs topic override (bundle id of the app that registered the token) */
  app_id?: string | null;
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
  /* true = a later attempt may succeed (network, 429, 5xx, expired provider token) */
  retryable?: boolean;
  /* true = the channel is not configured / disabled: nothing was sent */
  not_configured?: boolean;
}

export interface FcmCredentials {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface ApnsCredentials {
  team_id: string;
  key_id: string;
  bundle_id: string;
  environment: 'production' | 'sandbox';
  private_key: string;
}

export function providerOf(target: PushTarget): PushProviderCode {
  if (target.provider) return target.provider;

  return target.platform === 'ios' ? 'apns' : 'fcm';
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

export function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}
