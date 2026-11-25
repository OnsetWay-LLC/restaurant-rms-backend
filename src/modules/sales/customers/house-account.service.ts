import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { APP } from '../sales.constants';

import { SalCreditService } from './credit.service';
import type { CreditPosition } from './credit.service';

export interface HouseAccountCheck {
  /* true: SAL owns the credit decision for this customer, POS skips its own limit */
  handled: boolean;
  position: CreditPosition | null;
  sal_customer_id: string | null;
}

export interface HouseAccountInput {
  crm_customer_id: string;
  amount: Decimal.Value;
  branch_id: string;
  /* a POS approver who holds sal.credit_hold.override, verified by POS */
  override?: { userId: string; reason: string };
}

/*
 * The door between POS "on account" payments and SAL credit (CRM decision
 * C7: wallet = CRM wallet, house account = SAL credit). When the paying CRM
 * customer is linked to a corporate customer with house_account_enabled, the
 * limit is the SAL one and the exposure also counts what is already on
 * account in POS. Settlement stays with the existing cash vouchers.
 *
 * Called by POS inside its payment transaction, BEFORE its own limit check:
 *   const house = await this.houseAccount.checkOnAccountSale(trx, {...});
 *   if (!house.handled) { ...existing pos_credit_limits check... }
 * Throws 409 CREDIT_LIMIT_EXCEEDED (or a status error) like any SAL sale.
 */
@Injectable()
export class SalHouseAccountService {
  constructor(private readonly credit: SalCreditService) {}

  async checkOnAccountSale(
    trx: Knex.Transaction,
    input: HouseAccountInput,
  ): Promise<HouseAccountCheck> {
    const link = await trx('sal_customers')
      .withSchema(APP)
      .where({
        linked_crm_customer_id: input.crm_customer_id,
        house_account_enabled: true,
      })
      .whereNot({ status: 'inactive' })
      .select<{ id: string }[]>('id')
      .first();

    if (!link) return { handled: false, position: null, sal_customer_id: null };

    const result = await this.credit.assertCanSell(trx, {
      customerId: link.id,
      additional: new Decimal(input.amount),
      branchId: input.branch_id,
      documentType: 'pos_on_account',
      documentId: null,
      override: input.override,
    });

    return {
      handled: true,
      position: result.position,
      sal_customer_id: link.id,
    };
  }
}
