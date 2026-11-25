import {
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import {
  applyBranchScope,
  assertBranchInScope,
} from '../../../auth/authorization/data-scope';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { PayConfigService } from '../config/pay-config.service';
import { PayFeesService } from '../config/pay-fees.service';
import { PayIntentEvents } from './pay-intent-events';
import { AmountError, money4, toMinor } from '../common/pay-util';
import type {
  CancelIntentDto,
  CaptureIntentDto,
  ConfirmIntentDto,
  CreateIntentDto,
  ListIntentsQueryDto,
  RefundIntentDto,
} from '../dto/pay.dto';
import { APP, FINAL_STATUSES, MATCH_MARGIN } from '../payments.constants';
import type { IntentStatus } from '../payments.constants';
import type {
  DisputeRow,
  IntentRow,
  IntentView,
  ProviderConfigRow,
  RefundRow,
} from '../payments.types';
import { PaymentProviderError } from '../providers/payment-provider';
import type {
  ProviderIntentState,
  ProviderRefundState,
  ProviderRuntimeConfig,
} from '../providers/payment-provider';
import { ProviderRegistryService } from '../providers/provider-registry.service';

const PAYABLE_ORDER_STATUSES = [
  'draft',
  'confirmed',
  'in_kitchen',
  'ready',
  'served',
];
const IN_FLIGHT: IntentStatus[] = ['processing', 'authorized', 'succeeded'];
const RANK: Record<IntentStatus, number> = {
  requires_payment_method: 0,
  failed: 0,
  requires_confirmation: 1,
  requires_action: 2,
  processing: 3,
  authorized: 4,
  succeeded: 5,
  canceled: 5,
};
const METADATA_KEY = /^[A-Za-z0-9_]{1,40}$/;

interface OrderLite {
  id: string;
  branch_id: string;
  terminal_id: string;
  currency_code: string;
  status: string;
  payable_total: string | null;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}

/* a stale / out-of-order provider state must never move an intent backwards */
export function mayAdvance(from: IntentStatus, to: IntentStatus): boolean {
  if (from === to) return !FINAL_STATUSES.includes(from);
  if (FINAL_STATUSES.includes(from)) return false;
  if (to === 'requires_payment_method') {
    return (
      from === 'requires_confirmation' ||
      from === 'requires_action' ||
      from === 'processing' ||
      from === 'failed'
    );
  }

  return RANK[to] > RANK[from];
}

export function toProviderHttpError(error: unknown): HttpException {
  if (error instanceof HttpException) return error;

  if (error instanceof AmountError) {
    return new UnprocessableEntityException({
      code: error.code,
      message: error.message,
    });
  }

  if (error instanceof PaymentProviderError) {
    if (error.code.startsWith('PAY_') && !error.retryable) {
      return new UnprocessableEntityException({
        code: error.code,
        message: error.message,
      });
    }

    if (error.retryable) {
      return new ServiceUnavailableException({
        code: error.code,
        message: error.message,
      });
    }

    return new UnprocessableEntityException({
      code: 'PAY_PROVIDER_REJECTED',
      provider_code: error.code,
      message: error.message,
    });
  }

  return new ServiceUnavailableException({
    code: 'PAY_PROVIDER_ERROR',
    message: 'The payment provider call failed.',
  });
}

/*
 * FR-PAY-001/002/011/012/019 — the payment attempt lifecycle. The provider
 * is the truth for card state; this service mirrors it (API answers and
 * webhooks both go through applyState, which is monotonic and row-locked).
 */
@Injectable()
export class PayIntentsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly configs: PayConfigService,
    private readonly registry: ProviderRegistryService,
    private readonly fees: PayFeesService,
    private readonly events: PayIntentEvents,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  /* ---------------- reads ---------------- */

  private view(
    row: IntentRow,
    clientSecret: string | null = null,
    nextActionUrl: string | null = null,
    replay = false,
  ): IntentView {
    const { idempotency_key: key, ...rest } = row;

    void key;

    return {
      ...rest,
      client_secret: clientSecret,
      next_action_url: nextActionUrl,
      idempotent_replay: replay,
    };
  }

  async getRow(id: string): Promise<IntentRow> {
    const row = await this.db()('pay_intents')
      .withSchema(APP)
      .where({ id })
      .select<IntentRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'PAY_INTENT_NOT_FOUND',
        message: 'Payment was not found.',
      });
    }

    return row;
  }

  async get(id: string, scope: DataScope) {
    const row = await this.getRow(id);

    assertBranchInScope(scope, row.branch_id);

    const refunds = await this.db()('pay_refunds')
      .withSchema(APP)
      .where({ intent_id: id })
      .orderBy('created_at')
      .select<RefundRow[]>('*');
    const disputes = await this.db()('pay_disputes')
      .withSchema(APP)
      .where({ intent_id: id })
      .orderBy('created_at')
      .select<DisputeRow[]>('*');

    return { ...this.view(row), refunds, disputes };
  }

  async list(query: ListIntentsQueryDto, scope: DataScope) {
    const q = this.db()('pay_intents').withSchema(APP);

    applyBranchScope(q, 'branch_id', scope);

    if (query.branch_id) {
      assertBranchInScope(scope, query.branch_id);
      void q.where({ branch_id: query.branch_id });
    }

    if (query.status) void q.where({ status: query.status });
    if (query.source_type) void q.where({ source_type: query.source_type });
    if (query.source_id) void q.where({ source_id: query.source_id });
    if (query.from) void q.where('created_at', '>=', query.from);
    if (query.to) void q.where('created_at', '<=', query.to);

    const totalRow = await q
      .clone()
      .count('id as count')
      .first<{ count: string } | undefined>();
    const rows = await q
      .orderBy('created_at', 'desc')
      .limit(query.limit ?? 50)
      .offset(query.offset ?? 0)
      .select<IntentRow[]>('*');

    return {
      items: rows.map((r) => this.view(r)),
      total: Number(totalRow?.count ?? 0),
    };
  }

  /* ---------------- create ---------------- */

  private cleanMetadata(
    input: Record<string, string> | undefined,
  ): Record<string, string> {
    const out: Record<string, string> = {};

    for (const [key, value] of Object.entries(input ?? {}).slice(0, 20)) {
      if (METADATA_KEY.test(key) && typeof value === 'string')
        out[key] = value.slice(0, 200);
    }

    return out;
  }

  private async orderBalance(order: OrderLite): Promise<Decimal | null> {
    if (order.payable_total === null) return null;

    const paid = await this.db()('pos_payments')
      .withSchema(APP)
      .where({ order_id: order.id, status: 'completed' })
      .sum('amount as sum')
      .first<{ sum: string | null } | undefined>();
    const inFlight = await this.db()('pay_intents')
      .withSchema(APP)
      .where({ source_type: 'pos_order', source_id: order.id })
      .whereIn('status', IN_FLIGHT)
      .whereNull('pos_payment_id')
      .sum('amount as sum')
      .first<{ sum: string | null } | undefined>();

    return new Decimal(order.payable_total)
      .minus(paid?.sum ?? 0)
      .minus(inFlight?.sum ?? 0);
  }

  async create(
    dto: CreateIntentDto,
    userId: string | null,
    scope: DataScope | null,
  ): Promise<IntentView> {
    const sourceType = dto.source_type ?? 'manual';
    let branchId = dto.branch_id ?? null;
    let terminalId = dto.terminal_id ?? null;
    let currency = dto.currency ? dto.currency.toUpperCase() : null;

    if (sourceType !== 'manual' && !dto.source_id) {
      throw new UnprocessableEntityException({
        code: 'PAY_SOURCE_ID_REQUIRED',
        message: 'source_id is required for this source_type.',
      });
    }

    if (sourceType === 'pos_order') {
      const order = await this.db()('pos_orders')
        .withSchema(APP)
        .where({ id: dto.source_id })
        .select<OrderLite[]>(
          'id',
          'branch_id',
          'terminal_id',
          'currency_code',
          'status',
          'payable_total',
        )
        .first();

      if (!order) {
        throw new NotFoundException({
          code: 'PAY_ORDER_NOT_FOUND',
          message: 'The POS order was not found.',
        });
      }

      if (!PAYABLE_ORDER_STATUSES.includes(order.status)) {
        throw new ConflictException({
          code: 'PAY_ORDER_NOT_PAYABLE',
          message: `The order is ${order.status} and cannot take payments.`,
        });
      }

      if (currency && currency !== order.currency_code) {
        throw new UnprocessableEntityException({
          code: 'PAY_CURRENCY_MISMATCH',
          message: `The order currency is ${order.currency_code}.`,
        });
      }

      branchId = order.branch_id;
      terminalId = terminalId ?? order.terminal_id;
      currency = order.currency_code;

      const remaining = await this.orderBalance(order);

      if (
        remaining &&
        new Decimal(dto.amount).gt(remaining.plus(MATCH_MARGIN))
      ) {
        throw new UnprocessableEntityException({
          code: 'PAY_AMOUNT_EXCEEDS_BALANCE',
          message: 'The amount is more than what remains of the bill.',
          remaining: remaining.toFixed(3),
        });
      }
    }

    if (scope && branchId) assertBranchInScope(scope, branchId);

    const configRow = await this.configs.resolveEnabled(
      branchId,
      dto.provider_code,
    );

    currency = currency ?? configRow.default_currency;

    if (!currency) {
      throw new UnprocessableEntityException({
        code: 'PAY_CURRENCY_REQUIRED',
        message: 'Give the currency (the provider has no default currency).',
      });
    }

    try {
      toMinor(dto.amount, currency);
    } catch (error) {
      throw toProviderHttpError(error);
    }

    const amount = money4(dto.amount);
    const existing = await this.findByKey(configRow.id, dto.idempotency_key);

    if (existing) return this.replay(existing, amount, currency, dto);

    const captureMethod = dto.capture_method ?? configRow.capture_method;
    let row: IntentRow;

    try {
      const [inserted] = await this.db()('pay_intents')
        .withSchema(APP)
        .insert({
          config_id: configRow.id,
          provider_code: configRow.provider_code,
          branch_id: branchId,
          source_type: sourceType,
          source_id: dto.source_id ?? null,
          terminal_id: terminalId,
          customer_id: dto.customer_id ?? null,
          amount,
          currency,
          capture_method: captureMethod,
          idempotency_key: dto.idempotency_key,
          description: dto.description ?? null,
          metadata: JSON.stringify(this.cleanMetadata(dto.metadata)),
          created_by: userId,
        })
        .returning<IntentRow[]>('*');

      row = inserted;
    } catch (error) {
      if (isUniqueViolation(error)) {
        const again = await this.findByKey(configRow.id, dto.idempotency_key);

        if (again) return this.replay(again, amount, currency, dto);
      }

      throw error;
    }

    const provider = this.registry.get(configRow.provider_code);
    const runtime = this.configs.runtimeOf(configRow);
    let state: ProviderIntentState;

    try {
      state = await provider.createIntent(runtime, {
        amount,
        currency,
        capture_method: captureMethod,
        description: dto.description ?? null,
        metadata: {
          ...this.cleanMetadata(dto.metadata),
          rms_intent_id: row.id,
          rms_source_type: sourceType,
          ...(dto.source_id ? { rms_source_id: dto.source_id } : {}),
        },
        payment_method: dto.payment_method ?? null,
        confirm: dto.confirm ?? false,
        return_url: dto.return_url ?? null,
        idempotency_key: row.id,
      });
    } catch (error) {
      await this.markFailed(row.id, error);
      throw toProviderHttpError(error);
    }

    const saved = await this.applyState(row.id, state);

    return this.view(saved, state.client_secret, state.next_action_url);
  }

  private findByKey(
    configId: string,
    key: string,
  ): Promise<IntentRow | undefined> {
    return this.db()('pay_intents')
      .withSchema(APP)
      .where({ config_id: configId, idempotency_key: key })
      .select<IntentRow[]>('*')
      .first();
  }

  private replay(
    existing: IntentRow,
    amount: string,
    currency: string,
    dto: CreateIntentDto,
  ): IntentView {
    const sameSource =
      existing.source_type === (dto.source_type ?? 'manual') &&
      existing.source_id === (dto.source_id ?? null);

    if (
      !new Decimal(existing.amount).eq(amount) ||
      existing.currency !== currency ||
      !sameSource
    ) {
      throw new UnprocessableEntityException({
        code: 'PAY_IDEMPOTENCY_KEY_REUSED',
        message:
          'This idempotency_key was already used with a different payment.',
      });
    }

    return this.view(existing, null, null, true);
  }

  private async markFailed(id: string, error: unknown): Promise<void> {
    const code =
      error instanceof PaymentProviderError ? error.code : 'PAY_PROVIDER_ERROR';
    const message =
      error instanceof Error ? error.message : 'Provider call failed';

    await this.db()('pay_intents')
      .withSchema(APP)
      .where({ id })
      .whereNull('provider_intent_id')
      .update({
        status: 'failed',
        last_error_code: code.slice(0, 100),
        last_error_message: message.slice(0, 500),
        updated_at: new Date(),
      });
  }

  /* ---------------- state machine ---------------- */

  /*
   * Merges a provider state into the row under a row lock. Safe to call twice
   * and out of order (webhook + API answer): only forward moves are applied.
   */
  async applyState(id: string, state: ProviderIntentState): Promise<IntentRow> {
    const prev: { status: IntentStatus | null } = { status: null };
    const saved = await this.db().transaction(async (trx) => {
      const row = await trx('pay_intents')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .select<IntentRow[]>('*')
        .first();

      if (!row) {
        throw new NotFoundException({
          code: 'PAY_INTENT_NOT_FOUND',
          message: 'Payment was not found.',
        });
      }

      prev.status = row.status;
      const advance = mayAdvance(row.status, state.status);
      const next: IntentStatus = advance ? state.status : row.status;
      const patch: Record<string, unknown> = { updated_at: new Date() };

      if (!row.provider_intent_id && state.provider_intent_id) {
        patch.provider_intent_id = state.provider_intent_id;
      }

      if (advance) {
        patch.status = next;
        if (next === 'authorized' && !row.authorized_at)
          patch.authorized_at = new Date();
        if (next === 'canceled' && !row.canceled_at)
          patch.canceled_at = new Date();
      }

      const captured = state.amount_captured ?? state.amount ?? row.amount;

      if (next === 'succeeded') {
        patch.amount_captured = captured;
        if (!row.captured_at) patch.captured_at = new Date();
        patch.last_error_code = null;
        patch.last_error_message = null;
      } else if (state.error_code) {
        patch.last_error_code = state.error_code.slice(0, 100);
        patch.last_error_message =
          (state.error_message ?? '').slice(0, 500) || null;
      }

      if (state.card_brand && !row.card_brand)
        patch.card_brand = state.card_brand;
      if (state.card_last4 && !row.card_last4)
        patch.card_last4 = state.card_last4;
      if (state.auth_code && !row.auth_code) patch.auth_code = state.auth_code;
      if (state.receipt_url && !row.receipt_url)
        patch.receipt_url = state.receipt_url;

      if (state.fee_amount !== null) {
        patch.fee_amount = state.fee_amount;
        patch.fee_estimated = false;
      } else if (next === 'succeeded' && row.fee_amount === null) {
        const estimate = await this.fees.estimate(
          row.provider_code,
          row.currency,
          captured,
        );

        if (estimate !== null) {
          patch.fee_amount = estimate;
          patch.fee_estimated = true;
        }
      }

      const [updated] = await trx('pay_intents')
        .withSchema(APP)
        .where({ id })
        .update(patch)
        .returning<IntentRow[]>('*');

      return updated;
    });

    if (saved.status === 'succeeded' && prev.status !== 'succeeded')
      await this.events.emitSucceeded(saved);

    return saved;
  }

  /* ---------------- actions ---------------- */

  private async context(id: string, scope: DataScope | null) {
    const row = await this.getRow(id);

    if (scope) assertBranchInScope(scope, row.branch_id);

    const config: ProviderConfigRow = await this.configs.getRow(row.config_id);
    const provider = this.registry.get(row.provider_code);
    const runtime: ProviderRuntimeConfig = this.configs.runtimeOf(config);

    return { row, provider, runtime };
  }

  private requireProviderId(row: IntentRow): string {
    if (!row.provider_intent_id) {
      throw new ConflictException({
        code: 'PAY_INTENT_NOT_AT_PROVIDER',
        message:
          'This payment was never created at the provider; start a new one.',
      });
    }

    return row.provider_intent_id;
  }

  async confirm(
    id: string,
    dto: ConfirmIntentDto,
    scope: DataScope,
  ): Promise<IntentView> {
    const { row, provider, runtime } = await this.context(id, scope);
    const providerId = this.requireProviderId(row);

    if (
      ![
        'requires_payment_method',
        'requires_confirmation',
        'requires_action',
      ].includes(row.status)
    ) {
      throw new ConflictException({
        code: 'PAY_INTENT_STATE_INVALID',
        message: `A ${row.status} payment cannot be confirmed.`,
      });
    }

    let state: ProviderIntentState;

    try {
      state = await provider.confirmIntent(
        runtime,
        providerId,
        dto.payment_method ?? null,
        dto.return_url ?? null,
      );
    } catch (error) {
      throw toProviderHttpError(error);
    }

    const saved = await this.applyState(id, state);

    return this.view(saved, state.client_secret, state.next_action_url);
  }

  /* re-reads the provider (use after a 3DS redirect or a missed webhook) and returns the client secret */
  async refresh(id: string, scope: DataScope): Promise<IntentView> {
    const { row, provider, runtime } = await this.context(id, scope);
    const providerId = this.requireProviderId(row);
    let state: ProviderIntentState;

    try {
      state = await provider.retrieveIntent(runtime, providerId);
    } catch (error) {
      throw toProviderHttpError(error);
    }

    const saved = await this.applyState(id, state);

    return this.view(saved, state.client_secret, state.next_action_url);
  }

  async capture(
    id: string,
    dto: CaptureIntentDto,
    scope: DataScope,
  ): Promise<IntentView> {
    const { row, provider, runtime } = await this.context(id, scope);
    const providerId = this.requireProviderId(row);

    if (row.status !== 'authorized') {
      throw new ConflictException({
        code: 'PAY_INTENT_STATE_INVALID',
        message: 'Only an authorised payment can be captured.',
      });
    }

    const amount = dto.amount ? money4(dto.amount) : null;

    if (amount && new Decimal(amount).gt(row.amount)) {
      throw new UnprocessableEntityException({
        code: 'PAY_CAPTURE_EXCEEDS_AUTH',
        message: 'The capture is more than the authorised amount.',
      });
    }

    let state: ProviderIntentState;

    try {
      state = await provider.captureIntent(
        runtime,
        providerId,
        amount,
        row.currency,
        `cap_${row.id}`,
      );
    } catch (error) {
      throw toProviderHttpError(error);
    }

    const saved = await this.applyState(id, state);

    return this.view(saved);
  }

  async cancel(
    id: string,
    dto: CancelIntentDto,
    scope: DataScope,
  ): Promise<IntentView> {
    void dto;

    const { row, provider, runtime } = await this.context(id, scope);

    if (FINAL_STATUSES.includes(row.status)) {
      throw new ConflictException({
        code: 'PAY_INTENT_STATE_INVALID',
        message: `A ${row.status} payment cannot be canceled; refund it instead.`,
      });
    }

    if (!row.provider_intent_id) {
      const [updated] = await this.db()('pay_intents')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'canceled',
          canceled_at: new Date(),
          updated_at: new Date(),
        })
        .returning<IntentRow[]>('*');

      return this.view(updated);
    }

    let state: ProviderIntentState;

    try {
      state = await provider.cancelIntent(
        runtime,
        row.provider_intent_id,
        `can_${row.id}`,
      );
    } catch (error) {
      throw toProviderHttpError(error);
    }

    const saved = await this.applyState(id, state);

    return this.view(saved);
  }

  /* ---------------- refunds ---------------- */

  async refund(
    id: string,
    dto: RefundIntentDto,
    userId: string | null,
    scope: DataScope,
  ) {
    const { row, provider, runtime } = await this.context(id, scope);
    const providerId = this.requireProviderId(row);

    const prior = await this.db()('pay_refunds')
      .withSchema(APP)
      .where({ intent_id: id, idempotency_key: dto.idempotency_key })
      .select<RefundRow[]>('*')
      .first();

    if (prior) {
      if (dto.amount && !new Decimal(prior.amount).eq(dto.amount)) {
        throw new UnprocessableEntityException({
          code: 'PAY_IDEMPOTENCY_KEY_REUSED',
          message:
            'This idempotency_key was already used with a different refund.',
        });
      }

      return { refund: prior, idempotent_replay: true };
    }

    const refund = await this.db().transaction(async (trx) => {
      const locked = await trx('pay_intents')
        .withSchema(APP)
        .where({ id })
        .forUpdate()
        .select<IntentRow[]>('*')
        .first();

      if (!locked || locked.status !== 'succeeded') {
        throw new ConflictException({
          code: 'PAY_INTENT_STATE_INVALID',
          message: 'Only a captured payment can be refunded.',
        });
      }

      const reserved = await trx('pay_refunds')
        .withSchema(APP)
        .where({ intent_id: id })
        .whereIn('status', ['pending', 'succeeded'])
        .sum('amount as sum')
        .first<{ sum: string | null } | undefined>();
      const available = new Decimal(locked.amount_captured).minus(
        reserved?.sum ?? 0,
      );
      const wanted = dto.amount ? new Decimal(dto.amount) : available;

      if (wanted.lte(0) || wanted.gt(available)) {
        throw new UnprocessableEntityException({
          code: 'PAY_REFUND_EXCEEDS_PAID',
          message:
            'The refund is more than what remains of the captured amount.',
          refundable: available.toFixed(4),
        });
      }

      try {
        toMinor(wanted.toFixed(4), locked.currency);
      } catch (error) {
        throw toProviderHttpError(error);
      }

      const [inserted] = await trx('pay_refunds')
        .withSchema(APP)
        .insert({
          intent_id: id,
          amount: wanted.toFixed(4),
          currency: locked.currency,
          reason: dto.reason ?? null,
          note: dto.note ?? null,
          idempotency_key: dto.idempotency_key,
          created_by: userId,
        })
        .returning<RefundRow[]>('*');

      return inserted;
    });

    let state: ProviderRefundState;

    try {
      state = await provider.refund(runtime, {
        provider_intent_id: providerId,
        amount: refund.amount,
        currency: refund.currency,
        reason: refund.reason,
        idempotency_key: refund.id,
        metadata: { rms_intent_id: row.id, rms_refund_id: refund.id },
      });
    } catch (error) {
      await this.db()('pay_refunds')
        .withSchema(APP)
        .where({ id: refund.id })
        .update({
          status: 'failed',
          failure_code:
            error instanceof PaymentProviderError
              ? error.code.slice(0, 100)
              : 'PAY_PROVIDER_ERROR',
          updated_at: new Date(),
        });
      await this.recalcRefunded(id);
      throw toProviderHttpError(error);
    }

    const saved = await this.applyRefundState(refund.id, state);

    return { refund: saved, idempotent_replay: false };
  }

  /* used by the refund call and by refund.* webhooks */
  async applyRefundState(
    refundId: string,
    state: ProviderRefundState,
  ): Promise<RefundRow> {
    const [updated] = await this.db()('pay_refunds')
      .withSchema(APP)
      .where({ id: refundId })
      .update({
        provider_refund_id: state.provider_refund_id || null,
        status: state.status,
        failure_code: state.failure_code,
        updated_at: new Date(),
      })
      .returning<RefundRow[]>('*');

    await this.recalcRefunded(updated.intent_id);

    return updated;
  }

  async recalcRefunded(
    intentId: string,
    db: Knex | Knex.Transaction = this.db(),
  ): Promise<void> {
    const sum = await db('pay_refunds')
      .withSchema(APP)
      .where({ intent_id: intentId })
      .whereIn('status', ['pending', 'succeeded'])
      .sum('amount as sum')
      .first<{ sum: string | null } | undefined>();

    await db('pay_intents')
      .withSchema(APP)
      .where({ id: intentId })
      .update({
        amount_refunded: new Decimal(sum?.sum ?? 0).toFixed(4),
        updated_at: new Date(),
      });
  }
}
