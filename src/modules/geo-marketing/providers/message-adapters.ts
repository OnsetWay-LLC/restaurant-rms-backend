import type { MessageChannel } from '../../marketing/marketing.constants';
import type {
  MessageProvider,
  ProviderSendRequest,
  ProviderSendResult,
} from '../../marketing/providers/message-provider';
import { isRecord, parseObject, str } from '../geo-util';

import { FetchGeoHttpClient } from './geo-http';
import type { GeoHttpClient } from './geo-http';

const TIMEOUT_MS = 15_000;

/* a transport problem is worth a retry; the sender backs off 2 then 4 minutes */
function networkFailure(error: unknown): ProviderSendResult {
  const aborted = error instanceof Error && error.name === 'AbortError';

  return {
    ok: false,
    retryable: true,
    errorCode: aborted ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK_ERROR',
    errorMessage: aborted
      ? 'The provider did not answer in time.'
      : 'The provider could not be reached.',
  };
}

function parseBody(body: string): Record<string, unknown> {
  return parseObject(body) ?? {};
}

/* ------------------------------------------------------------------ */
/*  Twilio: SMS and WhatsApp through the Messages API                  */
/* ------------------------------------------------------------------ */

/*
 * Provider codes: `twilio_sms` (channel sms) and `twilio_whatsapp` (channel
 * whatsapp). Credentials (stored encrypted in mkt_provider_configs) are a JSON
 * object: {"account_sid":"AC...","auth_token":"...","messaging_service_sid":"MG..."}
 * (messaging_service_sid optional). sender_id = the From number (E.164; for
 * WhatsApp the approved WhatsApp sender). config (all optional):
 *   status_callback_url  public URL of /public/geo/webhooks/twilio/<channel>/status
 *   content_sid          approved Content Template SID (WhatsApp business-initiated);
 *                        the message text is sent as variable {{1}}
 * Nothing is sent until an admin activates the provider row.
 */
export class TwilioMessageProvider implements MessageProvider {
  readonly code: string;
  readonly channels: readonly MessageChannel[];

  constructor(
    private readonly channel: 'sms' | 'whatsapp',
    private readonly http: GeoHttpClient = new FetchGeoHttpClient(),
  ) {
    this.code = channel === 'sms' ? 'twilio_sms' : 'twilio_whatsapp';
    this.channels = [channel];
  }

  async send(request: ProviderSendRequest): Promise<ProviderSendResult> {
    const creds = parseObject(request.credentials);
    const sid = creds ? str(creds.account_sid) : null;
    const token = creds ? str(creds.auth_token) : null;

    if (!creds || !sid || !token) {
      return {
        ok: false,
        authError: true,
        errorCode: 'PROVIDER_NOT_CONFIGURED',
        errorMessage: 'Twilio credentials are missing.',
      };
    }

    const wa = this.channel === 'whatsapp';
    const service = str(creds.messaging_service_sid);
    const from = request.senderId;

    if (!service && !from) {
      return {
        ok: false,
        authError: true,
        errorCode: 'PROVIDER_SENDER_MISSING',
        errorMessage: 'No sender number is configured.',
      };
    }

    const params = new URLSearchParams();

    params.set(
      'To',
      wa ? `whatsapp:${request.destination}` : request.destination,
    );

    if (service) params.set('MessagingServiceSid', service);
    else if (from)
      params.set(
        'From',
        wa ? `whatsapp:${from.replace(/^whatsapp:/, '')}` : from,
      );

    const contentSid = str(request.config.content_sid);

    if (wa && contentSid) {
      params.set('ContentSid', contentSid);
      params.set('ContentVariables', JSON.stringify({ '1': request.body }));
    } else {
      params.set('Body', request.body);
    }

    const callback = str(request.config.status_callback_url);

    if (callback) params.set('StatusCallback', callback);

    try {
      const response = await this.http.request({
        url: `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`,
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
        timeout_ms: TIMEOUT_MS,
      });
      const data = parseBody(response.body);

      if (response.status >= 200 && response.status < 300) {
        const id = str(data.sid);

        return id
          ? { ok: true, status: 'sent', providerMessageId: id }
          : { ok: false, retryable: false, errorCode: 'PROVIDER_BAD_RESPONSE' };
      }

      const twilioCode = typeof data.code === 'number' ? data.code : null;
      const message = str(data.message) ?? undefined;

      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          authError: true,
          errorCode: 'PROVIDER_AUTH',
          errorMessage: message,
        };
      }

      /* 21211 / 21614 invalid or non-mobile number */
      if (
        twilioCode === 21211 ||
        twilioCode === 21614 ||
        twilioCode === 63015
      ) {
        return {
          ok: false,
          retryable: false,
          errorCode: 'invalid_number',
          errorMessage: message,
        };
      }

      /* 21610: the recipient replied STOP to this sender at carrier level */
      if (twilioCode === 21610) {
        return {
          ok: false,
          retryable: false,
          errorCode: 'RECIPIENT_OPTED_OUT',
          errorMessage: message,
        };
      }

      return {
        ok: false,
        retryable: response.status === 429 || response.status >= 500,
        errorCode:
          twilioCode !== null
            ? `TWILIO_${twilioCode}`
            : `HTTP_${response.status}`,
        errorMessage: message,
      };
    } catch (error: unknown) {
      return networkFailure(error);
    }
  }
}

/* ------------------------------------------------------------------ */
/*  Meta WhatsApp Cloud API                                            */
/* ------------------------------------------------------------------ */

/*
 * Provider code `meta_whatsapp` (channel whatsapp). Credentials JSON:
 *   {"access_token":"EAAG...","app_secret":"...","verify_token":"..."}
 * (app_secret and verify_token are used by the inbound webhook). config:
 *   phone_number_id   (required) the WhatsApp Business phone number id
 *   template_name     approved template with ONE body variable {{1}}; the whole
 *                     message text is sent as that variable. Required for
 *                     business-initiated messages (outside the 24 h window).
 *                     Without it a free-form text is sent, which Meta only
 *                     delivers inside a 24 h customer-service window.
 *   template_language "ar" (default) or "en" ...
 *   api_version       default "v21.0"
 * Nothing is sent until an admin activates the provider row.
 */
export class MetaWhatsAppProvider implements MessageProvider {
  readonly code = 'meta_whatsapp';
  readonly channels: readonly MessageChannel[] = ['whatsapp'];

  constructor(
    private readonly http: GeoHttpClient = new FetchGeoHttpClient(),
  ) {}

  async send(request: ProviderSendRequest): Promise<ProviderSendResult> {
    const creds = parseObject(request.credentials);
    const accessToken = creds ? str(creds.access_token) : null;
    const phoneNumberId = str(request.config.phone_number_id);

    if (!accessToken || !phoneNumberId) {
      return {
        ok: false,
        authError: true,
        errorCode: 'PROVIDER_NOT_CONFIGURED',
        errorMessage: 'Access token or phone_number_id is missing.',
      };
    }

    const version = str(request.config.api_version) ?? 'v21.0';
    const templateName = str(request.config.template_name);
    const language = str(request.config.template_language) ?? 'ar';
    /* template parameters may not contain new lines or tabs */
    const flat = request.body
      .replace(/[\r\n\t]+/g, ' | ')
      .replace(/ {4,}/g, '   ');
    const to = request.destination.replace(/^\+/, '');
    const payload = templateName
      ? {
          messaging_product: 'whatsapp',
          to,
          type: 'template',
          template: {
            name: templateName,
            language: { code: language },
            components: [
              { type: 'body', parameters: [{ type: 'text', text: flat }] },
            ],
          },
        }
      : {
          messaging_product: 'whatsapp',
          to,
          type: 'text',
          text: { body: request.body, preview_url: false },
        };

    try {
      const response = await this.http.request({
        url: `https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/messages`,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        timeout_ms: TIMEOUT_MS,
      });
      const data = parseBody(response.body);

      if (response.status >= 200 && response.status < 300) {
        const messages = Array.isArray(data.messages)
          ? (data.messages as unknown[])
          : [];
        const first = messages[0];
        const id = isRecord(first) ? str(first.id) : null;

        return id
          ? { ok: true, status: 'sent', providerMessageId: id }
          : { ok: false, retryable: false, errorCode: 'PROVIDER_BAD_RESPONSE' };
      }

      const error = isRecord(data.error) ? data.error : {};
      const metaCode = typeof error.code === 'number' ? error.code : null;
      const message = str(error.message) ?? undefined;

      /* 190: invalid or expired access token */
      if (response.status === 401 || metaCode === 190) {
        return {
          ok: false,
          authError: true,
          errorCode: 'PROVIDER_AUTH',
          errorMessage: message,
        };
      }

      /* 131026: the number is not on WhatsApp */
      if (metaCode === 131026) {
        return {
          ok: false,
          retryable: false,
          errorCode: 'invalid_number',
          errorMessage: message,
        };
      }

      /* 130429 / 131056 rate limits, 5xx: try again later */
      return {
        ok: false,
        retryable:
          response.status === 429 ||
          response.status >= 500 ||
          metaCode === 130429 ||
          metaCode === 131056 ||
          metaCode === 80007,
        errorCode:
          metaCode !== null ? `META_${metaCode}` : `HTTP_${response.status}`,
        errorMessage: message,
      };
    } catch (error: unknown) {
      return networkFailure(error);
    }
  }
}

/* what the admin screen shows so the owner knows what to paste where */
export const ADAPTER_CATALOG = [
  {
    provider_code: 'twilio_sms',
    channel: 'sms',
    credentials_example:
      '{"account_sid":"AC...","auth_token":"...","messaging_service_sid":"MG... (optional)"}',
    sender_id:
      'the Twilio From number in E.164, e.g. +9627XXXXXXXX (not needed with a messaging service)',
    config_keys: ['status_callback_url (optional)'],
    webhooks: [
      'POST /api/v1/public/geo/webhooks/twilio/sms/inbound',
      'POST /api/v1/public/geo/webhooks/twilio/sms/status',
    ],
  },
  {
    provider_code: 'twilio_whatsapp',
    channel: 'whatsapp',
    credentials_example:
      '{"account_sid":"AC...","auth_token":"...","messaging_service_sid":"MG... (optional)"}',
    sender_id:
      'the approved WhatsApp sender in E.164 (without the whatsapp: prefix)',
    config_keys: [
      'content_sid (approved Content Template with variable 1)',
      'status_callback_url (optional)',
    ],
    webhooks: [
      'POST /api/v1/public/geo/webhooks/twilio/whatsapp/inbound',
      'POST /api/v1/public/geo/webhooks/twilio/whatsapp/status',
    ],
  },
  {
    provider_code: 'meta_whatsapp',
    channel: 'whatsapp',
    credentials_example:
      '{"access_token":"EAAG...","app_secret":"...","verify_token":"choose-a-long-random-string"}',
    sender_id: 'not used',
    config_keys: [
      'phone_number_id (required)',
      'template_name (approved template, one body variable)',
      'template_language (default ar)',
      'api_version (default v21.0)',
    ],
    webhooks: ['GET and POST /api/v1/public/geo/webhooks/meta-whatsapp'],
  },
] as const;
