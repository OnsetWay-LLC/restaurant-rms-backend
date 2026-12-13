import { Injectable, Logger } from '@nestjs/common';

import { CnxConnectorsService } from '../../../payments/connectors/cnx-connectors.service';
import { CnxExecutorService } from '../../../payments/connectors/cnx-executor.service';
import type { QrSettingsRow } from '../qr.types';
import { errorMessage } from '../qr.constants';

import { CardProviderUnavailableError } from './kiosk-card.types';
import type {
  CardRefundRequest,
  CardRefundResult,
  CardSaleRequest,
  CardSaleResult,
  CardSaleState,
  KioskCardProvider,
} from './kiosk-card.types';

/* default: no card terminal configured */
@Injectable()
export class DisabledCardProvider implements KioskCardProvider {
  readonly code = 'disabled';

  isAvailable(): Promise<boolean> {
    return Promise.resolve(false);
  }

  start(): Promise<CardSaleResult> {
    return Promise.reject(
      new CardProviderUnavailableError('No card terminal is configured.'),
    );
  }

  status(): Promise<CardSaleResult> {
    return Promise.reject(
      new CardProviderUnavailableError('No card terminal is configured.'),
    );
  }

  cancel(): Promise<void> {
    return Promise.resolve();
  }

  refund(): Promise<CardRefundResult> {
    return Promise.resolve({
      state: 'manual',
      ref: null,
      reason: 'no_card_terminal_configured',
    });
  }
}

interface MockSale {
  amount: string;
  startedAt: number;
  cancelled: boolean;
}

const MOCK_APPROVE_AFTER_MS = 2500;

/*
 * Test double (kept in memory, lost on restart). The "customer" taps after
 * 2.5 s: approved, EXCEPT when the last digit of the amount in thousandths is
 * 9 (e.g. 4.509) which is declined. Refused when NODE_ENV=production.
 */
@Injectable()
export class MockCardProvider implements KioskCardProvider {
  readonly code = 'mock';
  private readonly sales = new Map<string, MockSale>();

  isAvailable(): Promise<boolean> {
    return Promise.resolve(process.env.NODE_ENV !== 'production');
  }

  start(
    _settings: QrSettingsRow,
    request: CardSaleRequest,
  ): Promise<CardSaleResult> {
    if (process.env.NODE_ENV === 'production') {
      return Promise.reject(
        new CardProviderUnavailableError(
          'The mock card terminal is not allowed in production.',
        ),
      );
    }

    const ref = `mock_${request.reference}_${request.attempt}`;

    this.sales.set(ref, {
      amount: request.amount,
      startedAt: Date.now(),
      cancelled: false,
    });

    return Promise.resolve({
      state: 'pending',
      ref,
      txn_ref: null,
      auth_code: null,
      reason: null,
    });
  }

  status(settings: QrSettingsRow, ref: string): Promise<CardSaleResult> {
    const sale = this.sales.get(ref);

    if (!sale) {
      return Promise.resolve({
        state: 'declined',
        ref,
        txn_ref: null,
        auth_code: null,
        reason: 'mock_sale_unknown',
      });
    }

    const base = { ref, txn_ref: null, auth_code: null, reason: null };

    if (sale.cancelled) {
      return Promise.resolve({ ...base, state: 'cancelled' });
    }

    /* C9: manual mode - only the cashier / test tool decides, through card-result */
    if (settings.kiosk_card_mock_mode === 'manual') {
      return Promise.resolve({ ...base, state: 'pending' });
    }

    if (Date.now() - sale.startedAt < MOCK_APPROVE_AFTER_MS) {
      return Promise.resolve({ ...base, state: 'pending' });
    }

    const milli = Math.round(Number(sale.amount) * 1000);

    if (milli % 10 === 9) {
      return Promise.resolve({
        ...base,
        state: 'declined',
        reason: 'mock_declined',
      });
    }

    return Promise.resolve({
      ...base,
      state: 'approved',
      txn_ref: `MOCKTXN-${ref.slice(-12)}`,
      auth_code: 'MOCK01',
    });
  }

  cancel(_settings: QrSettingsRow, ref: string): Promise<void> {
    const sale = this.sales.get(ref);

    if (sale) sale.cancelled = true;

    return Promise.resolve();
  }

  refund(
    _settings: QrSettingsRow,
    request: CardRefundRequest,
  ): Promise<CardRefundResult> {
    return Promise.resolve({
      state: 'refunded',
      ref: `MOCKREF-${request.reference.slice(0, 12)}`,
      reason: null,
    });
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0
    ? value.slice(0, 100)
    : typeof value === 'number'
      ? String(value)
      : null;
}

const APPROVED = ['approved', 'success', 'succeeded', 'paid', 'captured', 'ok'];
const DECLINED = [
  'declined',
  'failed',
  'rejected',
  'error',
  'refused',
  'denied',
];
const CANCELLED = ['cancelled', 'canceled', 'voided', 'aborted'];

/* maps whatever status word the terminal vendor uses */
export function normaliseCardState(raw: unknown): CardSaleState {
  const word = (text(raw) ?? '').toLowerCase();

  if (APPROVED.includes(word)) return 'approved';
  if (DECLINED.includes(word)) return 'declined';
  if (CANCELLED.includes(word)) return 'cancelled';

  return 'pending';
}

/*
 * Any card terminal / payment-terminal gateway that has an HTTP API, through
 * the N1 generic connector named in qr_settings.kiosk_card_connector_code.
 * The connector must define three ACTIVE endpoints (its request_mapping /
 * response_mapping adapt the vendor's JSON):
 *   card_start   input  { reference, amount, currency, device_ref, attempt }
 *   card_status  input  { ref, reference }
 *   card_cancel  input  { ref, reference }
 * and, OPTIONALLY, an active endpoint
 *   card_refund  input  { ref, reference, amount, currency, txn_ref }
 * which the kiosk uses to void / refund a sale the terminal approved AFTER the
 * order was cancelled (without it the refund is left to the manager: the
 * order is flagged refund_status = manual_required).
 * The mapped response of start / status is read as
 *   { status: approved|declined|cancelled|pending (or the vendor's words),
 *     ref?, txn_ref?, auth_code?, reason? }.
 */
@Injectable()
export class ConnectorCardProvider implements KioskCardProvider {
  readonly code = 'connector';
  private readonly logger = new Logger(ConnectorCardProvider.name);

  constructor(
    private readonly connectors: CnxConnectorsService,
    private readonly executor: CnxExecutorService,
  ) {}

  async isAvailable(settings: QrSettingsRow): Promise<boolean> {
    const code = settings.kiosk_card_connector_code;

    if (!code) return false;

    try {
      const connector = await this.connectors.getByCode(code);

      if (!connector.enabled) return false;

      const endpoints = await this.connectors.listEndpoints(connector.id);
      const active = new Set(
        endpoints.filter((e) => e.is_active).map((e) => e.code),
      );

      return ['card_start', 'card_status', 'card_cancel'].every((c) =>
        active.has(c),
      );
    } catch (error) {
      this.logger.warn(`card connector check failed: ${errorMessage(error)}`);

      return false;
    }
  }

  private connectorCode(settings: QrSettingsRow): string {
    if (!settings.kiosk_card_connector_code) {
      throw new CardProviderUnavailableError(
        'No card connector is configured.',
      );
    }

    return settings.kiosk_card_connector_code;
  }

  private parse(data: unknown, fallbackRef: string): CardSaleResult {
    const body = asRecord(data);

    return {
      state: normaliseCardState(body.status),
      ref: text(body.ref) ?? text(body.txn_ref) ?? fallbackRef,
      txn_ref: text(body.txn_ref),
      auth_code: text(body.auth_code),
      reason: text(body.reason),
    };
  }

  async start(
    settings: QrSettingsRow,
    request: CardSaleRequest,
  ): Promise<CardSaleResult> {
    const result = await this.executor
      .call(
        this.connectorCode(settings),
        'card_start',
        {
          reference: request.reference,
          amount: request.amount,
          currency: request.currency,
          device_ref: request.deviceRef,
          attempt: request.attempt,
        },
        { trigger: 'system', userId: null, correlationId: request.reference },
      )
      .catch((error: unknown) => {
        throw new CardProviderUnavailableError(errorMessage(error));
      });

    if (!result.ok) {
      throw new CardProviderUnavailableError(
        result.error ?? 'The card terminal did not accept the sale.',
      );
    }

    return this.parse(result.data, request.reference);
  }

  async status(
    settings: QrSettingsRow,
    ref: string,
    reference: string,
  ): Promise<CardSaleResult> {
    const result = await this.executor
      .call(
        this.connectorCode(settings),
        'card_status',
        { ref, reference },
        { trigger: 'system', userId: null, correlationId: reference },
      )
      .catch((error: unknown) => {
        throw new CardProviderUnavailableError(errorMessage(error));
      });

    if (!result.ok) {
      throw new CardProviderUnavailableError(
        result.error ?? 'The card terminal did not answer.',
      );
    }

    return this.parse(result.data, ref);
  }

  async cancel(
    settings: QrSettingsRow,
    ref: string,
    reference: string,
  ): Promise<void> {
    try {
      await this.executor.call(
        this.connectorCode(settings),
        'card_cancel',
        { ref, reference },
        { trigger: 'system', userId: null, correlationId: reference },
      );
    } catch (error) {
      this.logger.warn(
        `card cancel failed for ${reference}: ${errorMessage(error)}`,
      );
    }
  }

  async refund(
    settings: QrSettingsRow,
    request: CardRefundRequest,
  ): Promise<CardRefundResult> {
    const code = settings.kiosk_card_connector_code;

    if (!code) {
      return { state: 'manual', ref: null, reason: 'no_card_connector' };
    }

    try {
      const connector = await this.connectors.getByCode(code);
      const endpoints = await this.connectors.listEndpoints(connector.id);
      const has = endpoints.some(
        (e) => e.code === 'card_refund' && e.is_active,
      );

      if (!connector.enabled || !has) {
        return {
          state: 'manual',
          ref: null,
          reason: 'no_card_refund_endpoint',
        };
      }

      const result = await this.executor.call(
        code,
        'card_refund',
        {
          ref: request.ref,
          reference: request.reference,
          amount: request.amount,
          currency: request.currency,
          txn_ref: request.txn_ref,
        },
        { trigger: 'system', userId: null, correlationId: request.reference },
      );

      if (!result.ok) {
        return {
          state: 'failed',
          ref: null,
          reason: (result.error ?? 'refund_rejected').slice(0, 200),
        };
      }

      const body = asRecord(result.data);
      const word = (text(body.status) ?? 'refunded').toLowerCase();

      if (DECLINED.includes(word)) {
        return {
          state: 'failed',
          ref: text(body.ref),
          reason: text(body.reason) ?? word,
        };
      }

      return {
        state: 'refunded',
        ref: text(body.ref) ?? text(body.txn_ref),
        reason: null,
      };
    } catch (error) {
      return {
        state: 'failed',
        ref: null,
        reason: errorMessage(error).slice(0, 200),
      };
    }
  }
}
