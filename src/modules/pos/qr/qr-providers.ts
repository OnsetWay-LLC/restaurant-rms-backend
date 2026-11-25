import { Injectable, Logger } from '@nestjs/common';

import { maskPhone } from './qr.constants';

export interface WebPushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface WebPushMessage {
  title: string;
  body: string;
  /* the status page the notification opens */
  url: string;
  /* ask the device to vibrate */
  vibrate: number[];
}

export interface WebPushResult {
  ok: boolean;
  /* true when the subscription is dead (404 / 410) and must be dropped */
  gone: boolean;
  error?: string;
}

/*
 * Layer 1 of the ready notification (F7): Web Push. The default provider is
 * DISABLED. To enable it, write a provider backed by the "web-push" package
 * with the VAPID keys in the environment (QR_VAPID_PUBLIC_KEY,
 * QR_VAPID_PRIVATE_KEY, QR_VAPID_SUBJECT) and bind it to QR_WEB_PUSH_PROVIDER
 * in QrCoreModule. See NOTES.md.
 */
export interface WebPushProvider {
  readonly enabled: boolean;
  /* the VAPID public key the browser subscribes with; null when disabled */
  publicKey(): string | null;
  send(
    subscription: WebPushSubscription,
    message: WebPushMessage,
  ): Promise<WebPushResult>;
}

@Injectable()
export class DisabledWebPushProvider implements WebPushProvider {
  readonly enabled = false;

  publicKey(): string | null {
    return null;
  }

  send(): Promise<WebPushResult> {
    return Promise.resolve({
      ok: false,
      gone: false,
      error: 'Web Push is not enabled.',
    });
  }
}

export interface TransactionalMessage {
  channel: 'sms' | 'whatsapp';
  to: string;
  text: string;
  /* the tracker id, for the provider's own logs */
  reference: string;
}

export interface TransactionalResult {
  ok: boolean;
  error?: string;
}

/*
 * Layer 2 of the ready notification (F7): an SMS / WhatsApp message about
 * the customer's own order. It is TRANSACTIONAL (not marketing), so it needs
 * no marketing consent. The default provider only writes to the log.
 */
export interface NotificationProvider {
  sendTransactional(
    message: TransactionalMessage,
  ): Promise<TransactionalResult>;
}

@Injectable()
export class LogNotificationProvider implements NotificationProvider {
  private readonly logger = new Logger('QrNotificationProvider');

  sendTransactional(
    message: TransactionalMessage,
  ): Promise<TransactionalResult> {
    this.logger.log(
      `[${message.channel}] to ${maskPhone(message.to)} ref ${message.reference}: ${message.text}`,
    );

    return Promise.resolve({ ok: true });
  }
}
