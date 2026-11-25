import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { LoyaltyAccountingService } from '../accounting/loyalty-accounting.service';
import { addMonths, allocateFifo } from '../common/loyalty-math';
import { newId, writeEvent } from '../common/loyalty-util';
import type { LoyaltySettings, LotRow, TxRow } from '../loyalty.types';

import { PointsLedgerService } from './points-ledger.service';

export interface CreditInput {
  customer_id: string;
  branch_id: string;
  points: number;
  kind: 'earn' | 'bonus' | 'adjust';
  idempotency_key: string;
  user_id: string | null;
  settings: LoyaltySettings;
  device_id?: string | null;
  order_id?: string | null;
  invoice_id?: string | null;
  reason?: string | null;
  meta?: unknown;
  /* a negative balance (refund of spent points) is paid back by the new points */
  recover_debt: boolean;
}

export interface CreditResult {
  tx: TxRow;
  lot: LotRow;
  recovered: number;
}

export interface CancelInput {
  customer_id: string;
  branch_id: string;
  points: number;
  kind: 'cancel' | 'adjust';
  idempotency_key: string;
  user_id: string | null;
  settings: LoyaltySettings;
  device_id?: string | null;
  invoice_id?: string | null;
  refund_id?: string | null;
  order_id?: string | null;
  reason?: string | null;
  /* the lot of the earn being cancelled is taken first */
  prefer_lot_id?: string | null;
  /* an adjustment cannot make the balance negative, a refund can */
  allow_negative: boolean;
}

export interface CancelResult {
  tx: TxRow;
  from_lots: number;
  shortfall: number;
}

/*
 * LOY — the two high-level movements every feature shares: put points on
 * a new lot (earn, bonus, positive adjustment) and take points back
 * (refund cancel, negative adjustment). Always inside the caller's
 * transaction, with the customer already locked.
 */
@Injectable()
export class PointsEngineService {
  constructor(
    private readonly ledger: PointsLedgerService,
    private readonly accounting: LoyaltyAccountingService,
  ) {}

  unitValue(settings: LoyaltySettings): Decimal {
    return new Decimal(1).div(settings.points_per_unit);
  }

  async credit(
    trx: Knex.Transaction,
    input: CreditInput,
  ): Promise<CreditResult> {
    const txId = newId();
    const unit = this.unitValue(input.settings);
    const value = unit
      .mul(input.points)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const balanceBefore = await this.ledger.getBalance(trx, input.customer_id);
    const recovered =
      input.recover_debt && balanceBefore < 0
        ? Math.min(-balanceBefore, input.points)
        : 0;
    const entryId = await this.accounting.post(trx, {
      kind: input.kind === 'earn' ? 'earn' : 'grant',
      sourceEventId: `loy:${txId}`,
      parts: [{ branch_id: input.branch_id, amount: value.toFixed(4) }],
      description:
        input.kind === 'earn'
          ? 'Loyalty points earned (deferred)'
          : `Loyalty points granted (${input.kind})`,
      userId: input.user_id,
      method: input.settings.accounting_method,
    });
    const tx = await this.ledger.insertTx(trx, {
      id: txId,
      customer_id: input.customer_id,
      branch_id: input.branch_id,
      device_id: input.device_id,
      tx_type:
        input.kind === 'earn'
          ? 'earn'
          : input.kind === 'bonus'
            ? 'bonus'
            : 'adjust',
      points: input.points,
      value_amount: value.toFixed(4),
      order_id: input.order_id,
      invoice_id: input.invoice_id,
      idempotency_key: input.idempotency_key,
      journal_entry_id: entryId,
      reason: input.reason,
      meta: input.meta,
      user_id: input.user_id,
    });
    const lot = await this.ledger.createLot(trx, {
      customer_id: input.customer_id,
      branch_id: input.branch_id,
      earn_tx_id: tx.id,
      source: input.kind,
      points: input.points,
      remaining: input.points - recovered,
      expires_at: addMonths(new Date(), input.settings.expiry_months),
      unit_value: unit.toFixed(8),
    });

    return { tx, lot, recovered };
  }

  /*
   * Takes `points` back. The lots give what they have (the preferred lot
   * first, then first-expiring); what is already spent leaves the balance
   * negative when `allow_negative` (BR: refund of an earn whose points
   * were used) — the next earn pays it back.
   */
  async cancel(
    trx: Knex.Transaction,
    input: CancelInput,
  ): Promise<CancelResult> {
    const txId = newId();
    const lots = await this.ledger.lockedLots(trx, input.customer_id, false);

    if (input.prefer_lot_id) {
      lots.sort((a, b) => {
        if (a.id === input.prefer_lot_id) return -1;
        if (b.id === input.prefer_lot_id) return 1;

        return 0;
      });
    }

    const allocation = allocateFifo(lots, input.points);

    if (!input.allow_negative && allocation.total < input.points) {
      throw new UnprocessableEntityException({
        code: 'LOY_INSUFFICIENT_POINTS',
        message: 'The customer has fewer points than the amount to remove.',
        available: allocation.total,
      });
    }

    const unit = this.unitValue(input.settings);
    const value = unit
      .mul(input.points)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const entryId = await this.accounting.post(trx, {
      kind: input.kind === 'cancel' ? 'earn_reversal' : 'grant_reversal',
      sourceEventId: `loy:${txId}`,
      parts: [{ branch_id: input.branch_id, amount: value.toFixed(4) }],
      description:
        input.kind === 'cancel'
          ? 'Loyalty points cancelled by a refund'
          : 'Loyalty points removed by adjustment',
      userId: input.user_id,
      method: input.settings.accounting_method,
    });
    const tx = await this.ledger.insertTx(trx, {
      id: txId,
      customer_id: input.customer_id,
      branch_id: input.branch_id,
      device_id: input.device_id,
      tx_type: input.kind === 'cancel' ? 'cancel' : 'adjust',
      points: -input.points,
      value_amount: value.negated().toFixed(4),
      order_id: input.order_id,
      invoice_id: input.invoice_id,
      refund_id: input.refund_id,
      idempotency_key: input.idempotency_key,
      journal_entry_id: entryId,
      reason: input.reason,
      user_id: input.user_id,
    });

    await this.ledger.applyAllocations(
      trx,
      lots,
      allocation.allocations,
      'cancel',
      tx.id,
      input.branch_id,
    );

    const shortfall = input.points - allocation.total;

    if (shortfall > 0) {
      await writeEvent(trx, {
        type: 'negative_balance',
        severity: 'warning',
        customerId: input.customer_id,
        branchId: input.branch_id,
        payload: {
          tx_id: tx.id,
          shortfall,
          balance_after: tx.balance_after,
          refund_id: input.refund_id ?? null,
        },
      });
    }

    return { tx, from_lots: allocation.total, shortfall };
  }
}
