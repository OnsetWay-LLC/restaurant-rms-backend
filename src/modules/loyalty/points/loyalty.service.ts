import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { GiftCardsService } from '../gift-cards/gift-cards.service';
import type {
  GiftCardRedeemInput,
  GiftCardRedeemResult,
} from '../gift-cards/gift-cards.service';

import { AccountService } from './account.service';
import { EarnService } from './earn.service';
import type { EarnInput, EarnResult } from './earn.service';
import { RedeemService } from './redeem.service';
import type {
  PreviewInput,
  RedeemInput,
  RestoreResult,
  SpendResult,
} from './redeem.service';
import { RewardsService } from './rewards.service';
import type { RedeemRewardInput } from './rewards.service';

/*
 * LOY — the one door the POS and CRM call (see NOTES.md for the exact
 * wiring). Every method that takes a `trx` runs inside the caller's
 * transaction, so a failure in the sale rolls the points back with it.
 */
@Injectable()
export class LoyaltyService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly earn: EarnService,
    private readonly redeem: RedeemService,
    private readonly rewards: RewardsService,
    private readonly accounts: AccountService,
    private readonly giftCards: GiftCardsService,
  ) {}

  /* a paid invoice earns points (same transaction as the invoice) */
  earnForInvoice(trx: Knex.Transaction, input: EarnInput): Promise<EarnResult> {
    return this.earn.earnForInvoice(trx, input);
  }

  /* a refund takes the points back in proportion */
  reverseForRefund(
    trx: Knex.Transaction,
    input: {
      invoiceId: string;
      refundId: string;
      cumulativeRatio: string;
      userId: string;
      deviceId?: string | null;
    },
  ): Promise<{ cancelled: number; shortfall: number; tx_id: string | null }> {
    return this.earn.reverseForRefund(trx, input);
  }

  /* the 'loyalty_points' payment method */
  redeemPoints(
    trx: Knex.Transaction,
    input: RedeemInput,
  ): Promise<SpendResult> {
    return this.redeem.redeemPoints(trx, input);
  }

  previewRedemption(input: PreviewInput) {
    return this.redeem.previewRedemption(input);
  }

  /* refund of an invoice paid with points: back to the original lots */
  restoreRedemption(
    trx: Knex.Transaction,
    input: {
      paymentId?: string | null;
      redeemTxId?: string | null;
      ratio?: string | null;
      refundId?: string | null;
      userId: string;
      reason?: string | null;
      idempotencyKey?: string | null;
    },
  ): Promise<RestoreResult> {
    return this.redeem.restoreRedemption(trx, input);
  }

  /* a reward for points (free item / discount); the POS adds the item at price 0 */
  redeemReward(trx: Knex.Transaction, input: RedeemRewardInput) {
    return this.rewards.redeemReward(trx, input);
  }

  /* the same, in its own transaction (the manual endpoint) */
  redeemRewardStandalone(input: RedeemRewardInput) {
    return this.databaseService
      .getConnection()
      .transaction((trx) => this.rewards.redeemReward(trx, input));
  }

  /* a reward that left the order: the points go back (own transaction) */
  cancelRewardRedemption(
    redemptionId: string,
    reason: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ) {
    return this.rewards.cancelRedemption(redemptionId, reason, user, scope);
  }

  /* the 'gift_card' payment method */
  redeemGiftCard(
    trx: Knex.Transaction,
    input: GiftCardRedeemInput,
  ): Promise<GiftCardRedeemResult> {
    return this.giftCards.redeemGiftCard(trx, input);
  }

  restoreGiftCardRedemption(
    trx: Knex.Transaction,
    input: {
      paymentId?: string | null;
      redeemTxId?: string | null;
      amount?: string | null;
      refundId?: string | null;
      userId: string;
      reason?: string | null;
    },
  ) {
    return this.giftCards.restoreGiftCardRedemption(trx, input);
  }

  /*
   * What the till shows for a customer. 'full' = cashier with loy.redeem
   * (balance, expiry, next tier); 'tier_only' = a waiter.
   */
  getCustomerLoyalty(customerId: string, role: 'full' | 'tier_only') {
    return this.accounts.summary(customerId, role === 'full');
  }
}
