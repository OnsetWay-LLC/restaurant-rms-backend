import { Injectable, NotFoundException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';

import type { SetCreditLimitDto } from './dto/payment.dto';
import type { CreditLimitRow } from './orders.types';

const APP = 'app';

/*
 * Credit sales («on account»): a credit limit per customer and the open
 * balance = what was sold on account minus the receipt vouchers posted for
 * the customer, plus bounced cheques still open (pos_customer_debts, E2). The sales module (SAL) takes this over later.
 */
@Injectable()
export class CreditService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async balance(
    q: Knex | Knex.Transaction,
    customerId: string,
  ): Promise<Decimal> {
    const result = await q.raw<{ rows: { balance: string }[] }>(
      `SELECT (
          COALESCE((SELECT SUM(amount) FROM ${APP}.pos_payments
                     WHERE customer_id = ? AND method = 'on_account' AND status = 'completed'), 0)
        - COALESCE((SELECT SUM(v.amount) FROM ${APP}.acc_cash_vouchers v
                     JOIN ${APP}.acc_journal_entries je ON je.id = v.journal_entry_id
                     WHERE v.party_type = 'customer' AND v.party_id = ?
                       AND v.kind = 'receipt' AND je.status <> 'reversed'), 0)
        - COALESCE((SELECT SUM(amount) FROM ${APP}.pos_refunds
                     WHERE customer_id = ? AND method = 'on_account' AND status = 'completed'), 0)
        + COALESCE((SELECT SUM(amount) FROM ${APP}.pos_customer_debts
                     WHERE customer_id = ? AND status = 'open'), 0)
        )::text AS balance`,
      [customerId, customerId, customerId, customerId],
    );

    return new Decimal(result.rows[0]?.balance ?? 0);
  }

  async limitOf(
    q: Knex | Knex.Transaction,
    customerId: string,
  ): Promise<CreditLimitRow | undefined> {
    return q('pos_credit_limits')
      .withSchema(APP)
      .where({ customer_id: customerId })
      .select<CreditLimitRow[]>('*')
      .first();
  }

  async get(customerId: string) {
    const customer = await this.db()('crm_customers')
      .withSchema(APP)
      .where({ id: customerId })
      .select<{ id: string }[]>('id')
      .first();

    if (!customer) {
      throw new NotFoundException({
        code: 'CRM_CUSTOMER_NOT_FOUND',
        message: 'Customer was not found.',
      });
    }

    const limit = await this.limitOf(this.db(), customerId);
    const balance = await this.balance(this.db(), customerId);

    return {
      customer_id: customerId,
      credit_limit: limit?.credit_limit ?? null,
      is_active: limit?.is_active ?? false,
      open_balance: balance.toFixed(3),
      available: limit
        ? Decimal.max(
            new Decimal(limit.credit_limit).minus(balance),
            0,
          ).toFixed(3)
        : null,
    };
  }

  async set(customerId: string, dto: SetCreditLimitDto, userId: string) {
    await this.get(customerId);
    await this.db().raw(
      `INSERT INTO ${APP}.pos_credit_limits (customer_id, credit_limit, is_active, updated_by, updated_at)
       VALUES (?, ?, ?, ?, now())
       ON CONFLICT (customer_id) DO UPDATE
         SET credit_limit = EXCLUDED.credit_limit,
             is_active = EXCLUDED.is_active,
             updated_by = EXCLUDED.updated_by,
             updated_at = now()`,
      [customerId, dto.credit_limit, dto.is_active ?? true, userId],
    );

    return this.get(customerId);
  }
}
