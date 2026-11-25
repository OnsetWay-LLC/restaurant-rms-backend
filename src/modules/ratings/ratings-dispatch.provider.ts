import { Injectable, Logger } from '@nestjs/common';

export interface RatingRequestMessage {
  channel: 'sms';
  to: string;
  text: string;
  reference: string;
}

/*
 * FR-RTG-005: sends the rating link to the customer (SMS). The default
 * provider only logs; swap the useClass in ratings.module.ts for a real SMS
 * sender (N2_GEO_MKT builds the SMS adapters). Only customers with a recorded
 * consent are ever passed to it by the job.
 */
export interface RatingDispatcher {
  send(message: RatingRequestMessage): Promise<{ ok: boolean; error?: string }>;
}

@Injectable()
export class LogRatingDispatcher implements RatingDispatcher {
  private readonly logger = new Logger('RatingDispatcher');

  send(
    message: RatingRequestMessage,
  ): Promise<{ ok: boolean; error?: string }> {
    this.logger.log(
      `[${message.channel}] to ***${message.to.slice(-3)} ref ${message.reference}: ${message.text}`,
    );

    return Promise.resolve({ ok: true });
  }
}
