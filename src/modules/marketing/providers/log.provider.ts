import { randomUUID } from 'crypto';

import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { APP } from '../marketing.constants';
import type { MessageChannel } from '../marketing.constants';

import type {
  MessageProvider,
  ProviderSendRequest,
  ProviderSendResult,
} from './message-provider';

/*
 * Default provider: nothing leaves the system. Every "send" is written to
 * mkt_message_log. With config.auto_deliver (the default) it reports the
 * message as delivered at once, so reports can be tested end to end.
 */
@Injectable()
export class LogProvider implements MessageProvider {
  readonly code = 'log';
  readonly channels: readonly MessageChannel[] = [
    'sms',
    'whatsapp',
    'email',
    'push',
  ];

  constructor(private readonly databaseService: DatabaseService) {}

  async send(request: ProviderSendRequest): Promise<ProviderSendResult> {
    const providerMessageId = `log-${randomUUID()}`;
    const delivered = request.config.auto_deliver !== false;

    await this.databaseService
      .getConnection()('mkt_message_log')
      .withSchema(APP)
      .insert({
        message_id: request.messageId,
        provider_code: this.code,
        channel: request.channel,
        destination: request.destination,
        sender_id: request.senderId,
        subject: request.subject,
        body: request.body,
        status: delivered ? 'delivered' : 'sent',
        response: JSON.stringify({ providerMessageId }),
      });

    return {
      ok: true,
      status: delivered ? 'delivered' : 'sent',
      providerMessageId,
    };
  }
}
