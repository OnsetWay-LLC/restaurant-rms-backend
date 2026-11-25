import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { newId } from '../common/loyalty-util';
import { LOYALTY_APP as APP } from '../loyalty.types';
import type {
  CustomerLite,
  LotRow,
  PointTxType,
  TxRow,
} from '../loyalty.types';

export interface NewTx {
  id?: string;
  customer_id: string;
  branch_id: string;
  device_id?: string | null;
  tx_type: PointTxType;
  points: number;
  value_amount: string;
  order_id?: string | null;
  invoice_id?: string | null;
  refund_id?: string | null;
  payment_id?: string | null;
  lot_id?: string | null;
  reverses_tx_id?: string | null;
  idempotency_key: string;
  journal_entry_id?: string | null;
  reason?: string | null;
  meta?: unknown;
  user_id: string | null;
}

export interface Allocation {
  lot_id: string;
  branch_id: string;
  points: number;
}

/*
 * LOY — the low-level ledger. Every point operation of a customer runs
 * under a row lock on the customer (FOR NO KEY UPDATE, so the foreign
 * keys of other writers are not blocked); the ledger is append-only, a
 * lot is one earn with its own expiry, lots are consumed first-expiring
 * first (BR-LOY-13).
 */
@Injectable()
export class PointsLedgerService {
  /* locks the customer row for the rest of the transaction */
  async lockCustomer(
    trx: Knex.Transaction,
    customerId: string,
  ): Promise<CustomerLite> {
    const row = await trx('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .forNoKeyUpdate()
      .select<CustomerLite[]>(
        'id',
        'name',
        'phone',
        'anonymized_at',
        'merged_into',
        'is_blacklisted',
        'loyalty_enrolled',
      )
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'Customer was not found.',
      });
    }

    return row;
  }

  assertUsable(customer: CustomerLite): void {
    if (customer.anonymized_at || customer.merged_into) {
      throw new ConflictException({
        code: 'CRM_CUSTOMER_INACTIVE',
        message: 'This customer file is anonymized or merged.',
      });
    }

    if (!customer.loyalty_enrolled) {
      throw new UnprocessableEntityException({
        code: 'LOY_NOT_ENROLLED',
        message: 'The customer is not enrolled in the loyalty program.',
      });
    }
  }

  async getBalance(
    db: Knex | Knex.Transaction,
    customerId: string,
  ): Promise<number> {
    const row = await db('loy_balances')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .select<{ balance: number }[]>('balance')
      .first();

    return row?.balance ?? 0;
  }

  async findByKey(
    db: Knex | Knex.Transaction,
    key: string,
  ): Promise<TxRow | undefined> {
    return db('loy_point_transactions')
      .withSchema(APP)
      .where({ idempotency_key: key })
      .select<TxRow[]>('*')
      .first();
  }

  /*
   * Appends one ledger row and moves the running balance in the same
   * statement order (the customer lock is already held). The first row of
   * the program also locks the settings that may only be chosen once.
   */
  async insertTx(trx: Knex.Transaction, input: NewTx): Promise<TxRow> {
    const moved = await trx.raw<{ rows: { balance: number }[] }>(
      `INSERT INTO ${APP}.loy_balances (customer_id, balance) VALUES (?, ?)
       ON CONFLICT (customer_id) DO UPDATE
         SET balance = ${APP}.loy_balances.balance + EXCLUDED.balance,
             updated_at = now()
       RETURNING balance`,
      [input.customer_id, input.points],
    );
    const balanceAfter = moved.rows[0].balance;
    const [row] = await trx('loy_point_transactions')
      .withSchema(APP)
      .insert({
        id: input.id ?? newId(),
        customer_id: input.customer_id,
        branch_id: input.branch_id,
        device_id: input.device_id ?? null,
        tx_type: input.tx_type,
        points: input.points,
        value_amount: input.value_amount,
        balance_after: balanceAfter,
        order_id: input.order_id ?? null,
        invoice_id: input.invoice_id ?? null,
        refund_id: input.refund_id ?? null,
        payment_id: input.payment_id ?? null,
        lot_id: input.lot_id ?? null,
        reverses_tx_id: input.reverses_tx_id ?? null,
        idempotency_key: input.idempotency_key,
        journal_entry_id: input.journal_entry_id ?? null,
        reason: input.reason ?? null,
        meta: input.meta === undefined ? null : JSON.stringify(input.meta),
        created_by: input.user_id,
      })
      .returning<TxRow[]>('*');

    await trx('loy_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .whereNull('locked_at')
      .update({ locked_at: trx.fn.now() });

    return row;
  }

  async createLot(
    trx: Knex.Transaction,
    input: {
      customer_id: string;
      branch_id: string;
      earn_tx_id: string;
      source: 'earn' | 'bonus' | 'adjust';
      points: number;
      remaining: number;
      expires_at: Date;
      unit_value: string;
    },
  ): Promise<LotRow> {
    const [lot] = await trx('loy_point_lots')
      .withSchema(APP)
      .insert({
        customer_id: input.customer_id,
        branch_id: input.branch_id,
        earn_tx_id: input.earn_tx_id,
        source: input.source,
        expires_at: input.expires_at,
        original_expires_at: input.expires_at,
        points_original: input.points,
        points_remaining: input.remaining,
        unit_value: input.unit_value,
      })
      .returning<LotRow[]>('*');

    return lot;
  }

  /*
   * The lots with points left, earliest expiry first (then oldest earn).
   * `usable` leaves out lots whose date has passed (the expiry job has not
   * flagged them yet).
   */
  async lockedLots(
    trx: Knex.Transaction,
    customerId: string,
    usable: boolean,
  ): Promise<LotRow[]> {
    const q = trx('loy_point_lots')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .andWhere('points_remaining', '>', 0)
      .whereNull('expired_at');

    if (usable) q.andWhere('expires_at', '>', trx.fn.now());

    return q
      .orderBy('expires_at', 'asc')
      .orderBy('earned_at', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .select<LotRow[]>('*');
  }

  /* takes the points off the lots and records what took them */
  async applyAllocations(
    trx: Knex.Transaction,
    lots: LotRow[],
    allocations: Allocation[],
    kind: 'redeem' | 'expire' | 'cancel',
    txId: string,
    branchId: string,
  ): Promise<void> {
    const byId = new Map(lots.map((lot) => [lot.id, lot]));

    for (const allocation of allocations) {
      const lot = byId.get(allocation.lot_id);

      if (!lot || allocation.points > lot.points_remaining) {
        throw new ConflictException({
          code: 'LOY_LOT_CHANGED',
          message: 'The points lots changed while the operation ran.',
        });
      }

      lot.points_remaining -= allocation.points;

      await trx('loy_point_lots')
        .withSchema(APP)
        .where({ id: lot.id })
        .update({ points_remaining: lot.points_remaining });
      await trx('loy_lot_consumptions').withSchema(APP).insert({
        lot_id: lot.id,
        tx_id: txId,
        kind,
        points: allocation.points,
        branch_id: branchId,
      });
    }
  }
}
