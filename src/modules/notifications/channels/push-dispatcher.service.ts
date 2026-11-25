import { randomBytes } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';

import { ApnsPushProvider } from './apns-push.provider';
import { FcmPushProvider } from './fcm-push.provider';
import { NtfChannelsService } from './ntf-channels.service';
import { providerOf } from './push.types';
import type { PushMessage, PushSendResult, PushTarget } from './push.types';

/*
 * Z2_FIN - the single entry point for push. It routes a target to FCM or APNs
 * and refuses to pretend:
 *   sendStrict(): staff notifications. A channel that is not configured /
 *                 enabled returns { ok:false, not_configured:true } and
 *                 nothing is sent.
 *   send():       the CustomerPushProvider contract of the direct channels
 *                 module (DRC_PUSH_PROVIDER). While no provider is configured
 *                 it keeps the old log-only behaviour (a "mock_" reference, a
 *                 token starting with "invalid_" simulates a dead token), so
 *                 customer flows keep working in development; once FCM / APNs
 *                 is configured and enabled the real adapters are used.
 */
@Injectable()
export class PushDispatcherService {
  readonly name = 'push-dispatcher';
  private readonly logger = new Logger(PushDispatcherService.name);

  constructor(
    private readonly channels: NtfChannelsService,
    private readonly fcm: FcmPushProvider,
    private readonly apns: ApnsPushProvider,
  ) {}

  async sendStrict(
    target: PushTarget,
    message: PushMessage,
  ): Promise<PushSendResult> {
    const provider = providerOf(target);

    if (provider === 'fcm') {
      const credentials = await this.channels.fcmCredentials();

      if (!credentials) return this.notConfigured('fcm');

      return this.fcm.send(credentials, target, message);
    }

    const credentials = await this.channels.apnsCredentials();

    if (!credentials) return this.notConfigured('apns');

    return this.apns.send(credentials, target, message);
  }

  async send(
    target: PushTarget,
    message: PushMessage,
  ): Promise<PushSendResult> {
    const readiness = await this.channels.readiness();
    const provider = providerOf(target);

    if (provider === 'fcm' ? readiness.fcm : readiness.apns) {
      return this.sendStrict(target, message);
    }

    if (target.token.startsWith('invalid_')) {
      return {
        ok: false,
        provider_ref: null,
        invalid_token: true,
        error: 'token_invalid',
      };
    }

    this.logger.log(
      `[push not configured] ${target.platform} ...${target.token.slice(-4)}: ${message.title.slice(0, 40)}`,
    );

    return {
      ok: true,
      provider_ref: `mock_${randomBytes(4).toString('hex')}`,
      invalid_token: false,
      error: null,
    };
  }

  private notConfigured(provider: string): PushSendResult {
    return {
      ok: false,
      provider_ref: null,
      invalid_token: false,
      error: `PUSH_NOT_CONFIGURED: ${provider} is not configured or not enabled`,
      not_configured: true,
    };
  }
}
