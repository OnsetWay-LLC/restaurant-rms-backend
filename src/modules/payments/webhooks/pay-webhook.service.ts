import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { PayConfigService } from '../config/pay-config.service';
import { PayIntentsService } from '../intents/pay-intents.service';
import { APP, errorMessage } from '../payments.constants';
import type {
  IntentRow,
  ProviderConfigRow,
  RefundRow,
} from '../payments.types';
import { PaymentProviderError } from '../providers/payment-provider';
import type {
  ProviderRuntimeConfig,
  ProviderWebhookEvent,
} from '../providers/payment-provider';
import { ProviderRegistryService } from '../providers/provider-registry.service';

import { PayDisputesService } from './pay-disputes.service';

interface EventRow {
  id: string;
  status: 'received' | 'processed' | 'ignored' | 'failed';
}

interface Outcome {
  status: 'processed' | 'ignored';
  intent_id: string | null;
}

/*
 * FR-PAY-003 / BR-PAY-04: provider webhooks. The signature of the RAW body is
 * verified first; every event id is stored once, so a retry from the
 * provider is a no-op. Processing failures answer 500 so the provider
 * retries (the stored row is then re-processed, not skipped).
 */
@Injectable()
export class PayWebhookService {
  private readonly logger = new Logger(PayWebhookService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly configs: PayConfigService,
    private readonly registry: ProviderRegistryService,
    private readonly intents: PayIntentsService,
    private readonly disputes: PayDisputesService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async ingest(
    configId: string,
    raw: Buffer | undefined,
    signature: string | undefined,
  ): Promise<{ received: true; duplicate: boolean }> {
    let configRow: ProviderConfigRow;

    try {
      configRow = await this.configs.getRow(configId);
    } catch {
      throw new NotFoundException({
        code: 'PAY_CONFIG_NOT_FOUND',
        message: 'Unknown webhook endpoint.',
      });
    }

    if (!raw) {
      throw new BadRequestException({
        code: 'PAY_RAW_BODY_REQUIRED',
        message:
          'The server must be started with rawBody enabled (NestFactory.create(..., { rawBody: true })).',
      });
    }

    const provider = this.registry.get(configRow.provider_code);
    const runtime = this.configs.runtimeOf(configRow);
    let event: ProviderWebhookEvent;

    try {
      event = provider.parseWebhook(
        runtime,
        raw.toString('utf8'),
        signature,
        Date.now(),
      );
    } catch (error) {
      if (error instanceof PaymentProviderError) {
        if (
          error.code === 'PAY_WEBHOOK_SECRET_NOT_SET' ||
          error.code === 'PAY_WEBHOOK_SIGNATURE_INVALID'
        ) {
          throw new UnauthorizedException({
            code: error.code,
            message: error.message,
          });
        }

        throw new BadRequestException({
          code: error.code,
          message: error.message,
        });
      }

      throw error;
    }

    const payload: unknown = JSON.parse(raw.toString('utf8'));
    const inserted = await this.db()('pay_events')
      .withSchema(APP)
      .insert({
        config_id: configRow.id,
        provider_code: configRow.provider_code,
        event_id: event.id,
        event_type: event.type,
        payload: JSON.stringify(payload),
      })
      .onConflict(['provider_code', 'event_id'])
      .ignore()
      .returning<EventRow[]>(['id', 'status']);
    let eventRowId: string;

    if (inserted.length > 0) {
      eventRowId = inserted[0].id;
    } else {
      const existing = await this.db()('pay_events')
        .withSchema(APP)
        .where({ provider_code: configRow.provider_code, event_id: event.id })
        .select<EventRow[]>('id', 'status')
        .first();

      if (!existing) return { received: true, duplicate: true };
      if (existing.status === 'processed' || existing.status === 'ignored') {
        return { received: true, duplicate: true };
      }

      eventRowId = existing.id;
    }

    try {
      const outcome = await this.process(
        configRow.provider_code,
        runtime,
        event,
      );

      await this.db()('pay_events')
        .withSchema(APP)
        .where({ id: eventRowId })
        .update({
          status: outcome.status,
          intent_id: outcome.intent_id,
          error: null,
          processed_at: new Date(),
        });
    } catch (error) {
      this.logger.error(`webhook ${event.type} failed: ${errorMessage(error)}`);
      await this.db()('pay_events')
        .withSchema(APP)
        .where({ id: eventRowId })
        .update({ status: 'failed', error: errorMessage(error).slice(0, 500) });
      throw error;
    }

    return { received: true, duplicate: false };
  }

  private findIntent(
    providerCode: string,
    providerIntentId: string | null,
  ): Promise<IntentRow | undefined> {
    if (!providerIntentId) return Promise.resolve(undefined);

    return this.db()('pay_intents')
      .withSchema(APP)
      .where({
        provider_code: providerCode,
        provider_intent_id: providerIntentId,
      })
      .select<IntentRow[]>('*')
      .first();
  }

  private async process(
    providerCode: string,
    runtime: ProviderRuntimeConfig,
    event: ProviderWebhookEvent,
  ): Promise<Outcome> {
    if (event.kind === 'intent' && event.intent) {
      const intent = await this.findIntent(
        providerCode,
        event.intent.provider_intent_id,
      );

      if (!intent) return { status: 'ignored', intent_id: null };

      let saved = await this.intents.applyState(intent.id, event.intent);

      /* the event body has no card details / fee: read them once the money moved */
      if (saved.status === 'succeeded' || saved.status === 'authorized') {
        if (
          !saved.card_last4 ||
          saved.fee_estimated ||
          saved.fee_amount === null
        ) {
          try {
            const full = await this.registry
              .get(providerCode)
              .retrieveIntent(runtime, event.intent.provider_intent_id);

            saved = await this.intents.applyState(intent.id, full);
          } catch (error) {
            this.logger.warn(
              `could not enrich ${intent.id}: ${errorMessage(error)}`,
            );
          }
        }
      }

      return { status: 'processed', intent_id: saved.id };
    }

    if (event.kind === 'refund' && event.refund) {
      const state = event.refund;
      const known = await this.db()('pay_refunds')
        .withSchema(APP)
        .where({ provider_refund_id: state.provider_refund_id })
        .select<RefundRow[]>('*')
        .first();

      if (known) {
        await this.intents.applyRefundState(known.id, state);

        return { status: 'processed', intent_id: known.intent_id };
      }

      /* a refund made in the provider dashboard: record it so totals stay true */
      const intent = await this.findIntent(
        providerCode,
        state.provider_intent_id,
      );

      if (!intent || !state.amount)
        return { status: 'ignored', intent_id: null };

      await this.db()('pay_refunds')
        .withSchema(APP)
        .insert({
          intent_id: intent.id,
          provider_refund_id: state.provider_refund_id,
          amount: state.amount,
          currency: intent.currency,
          status: state.status,
          failure_code: state.failure_code,
          note: 'Created outside the system (provider dashboard)',
          idempotency_key: `wh_${state.provider_refund_id}`,
        })
        .onConflict(['intent_id', 'idempotency_key'])
        .ignore();
      await this.intents.recalcRefunded(intent.id);

      return { status: 'processed', intent_id: intent.id };
    }

    if (event.kind === 'dispute' && event.dispute) {
      const result = await this.disputes.upsertFromProvider(
        providerCode,
        event.dispute,
      );

      return { status: 'processed', intent_id: result.intent_id };
    }

    return { status: 'ignored', intent_id: null };
  }
}
