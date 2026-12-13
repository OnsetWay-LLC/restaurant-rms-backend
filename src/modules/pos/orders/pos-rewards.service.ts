import { Injectable, Logger } from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { LoyaltyService } from '../../loyalty/points/loyalty.service';

const APP = 'app';

/*
 * B8: gives the points back when a free-item reward is no longer on the
 * order (line removed / voided, order cancelled, discount taken off).
 * It runs after the order change, in its own transaction, and never throws:
 * a failure here is logged and the next call tries again.
 */
@Injectable()
export class PosRewardsService {
  private readonly logger = new Logger(PosRewardsService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly loyalty: LoyaltyService,
  ) {}

  /* reward discounts whose line is gone (or whose order was cancelled) */
  async sweep(
    orderId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<void> {
    try {
      const rows = await this.databaseService
        .getConnection()('pos_order_discounts as d')
        .withSchema(APP)
        .join('pos_orders as o', 'o.id', 'd.order_id')
        .leftJoin('pos_order_lines as l', 'l.id', 'd.line_id')
        .where({ 'd.order_id': orderId, 'd.source': 'loyalty_reward' })
        .where('d.status', 'active')
        .whereNotNull('d.reward_redemption_id')
        .andWhere((b) => {
          void b
            .whereNot('l.status', 'active')
            .orWhere('o.status', 'cancelled');
        })
        .select<{ id: string; reward_redemption_id: string }[]>(
          'd.id',
          'd.reward_redemption_id',
        );

      for (const row of rows) {
        await this.databaseService
          .getConnection()('pos_order_discounts')
          .withSchema(APP)
          .where({ id: row.id })
          .update({
            status: 'removed',
            removed_by: user.claims.sub,
            removed_at: new Date(),
          });
        await this.release(row.reward_redemption_id, user, scope);
      }
    } catch (error) {
      this.logger.warn(
        `reward sweep failed for order ${orderId}: ${String(error)}`,
      );
    }
  }

  /* gives one redemption back; "already cancelled" is fine */
  async release(
    redemptionId: string,
    user: AuthenticatedUserContext,
    scope: DataScope,
  ): Promise<void> {
    try {
      await this.loyalty.cancelRewardRedemption(
        redemptionId,
        'Free item removed from the order',
        user,
        scope,
      );
    } catch (error) {
      const code = (error as { response?: { code?: string } }).response?.code;

      if (code !== 'LOY_REDEMPTION_CANCELLED') {
        this.logger.warn(
          `reward ${redemptionId} was not given back: ${String(error)}`,
        );
      }
    }
  }
}
