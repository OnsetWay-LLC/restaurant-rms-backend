import { Injectable, Logger } from '@nestjs/common';

import { errorMessage } from '../payments.constants';
import type { IntentRow } from '../payments.types';

export type IntentSucceededListener = (intent: IntentRow) => Promise<void>;

/*
 * In-process hook so other modules (DRC) can react when a card payment
 * becomes "succeeded" (webhook, refresh or confirm) without PaymentsModule
 * depending on them. A failing listener never breaks the payment itself.
 */
@Injectable()
export class PayIntentEvents {
  private readonly logger = new Logger(PayIntentEvents.name);
  private readonly succeeded: IntentSucceededListener[] = [];

  onSucceeded(listener: IntentSucceededListener): void {
    this.succeeded.push(listener);
  }

  async emitSucceeded(intent: IntentRow): Promise<void> {
    for (const listener of this.succeeded) {
      try {
        await listener(intent);
      } catch (error) {
        this.logger.warn(
          `intent ${intent.id} listener failed: ${errorMessage(error)}`,
        );
      }
    }
  }
}
