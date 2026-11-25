import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import { LoyaltyAccountingService } from '../accounting/loyalty-accounting.service';
import { newId } from '../common/loyalty-util';
import { GiftCardsService } from '../gift-cards/gift-cards.service';
import { PointsLedgerService } from '../ledger/points-ledger.service';
import { LOYALTY_APP as APP } from '../loyalty.types';
import type { AmountPart, LotRow } from '../loyalty.types';
import { BonusService } from '../points/bonus.service';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';

const TICK_MS = 15 * 60 * 1000;
const START_DELAY_MS = 20 * 1000;
const BATCH = 200;

export interface JobsSummary {
  revalued: number;
  customers_expired: number;
  points_expired: number;
  failed_customers: number;
  birthday_bonuses: number;
  profile_bonuses: number;
  gift_cards_expired: number;
}

/*
 * LOY jobs (decision C2: a plain timer, no queue). Runs once shortly after
 * the application starts — so days missed while the server was down are
 * processed — and then every 15 minutes: point expiry (per customer, under
 * the customer lock, idempotent because an expired lot is flagged),
 * revaluation after a point-value change, birthday / profile bonuses (each
 * once per period) and gift-card expiry. An overlap guard keeps two ticks
 * from running together.
 */
@Injectable()
export class LoyaltyJobsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(LoyaltyJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private starter: NodeJS.Timeout | null = null;
  private running = false;
  private lastDaily = '';

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly ledger: PointsLedgerService,
    private readonly accounting: LoyaltyAccountingService,
    private readonly settings: LoyaltySettingsService,
    private readonly bonus: BonusService,
    private readonly giftCards: GiftCardsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  onApplicationBootstrap(): void {
    this.starter = setTimeout(() => void this.tick(), START_DELAY_MS);
    this.starter.unref();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.starter) clearTimeout(this.starter);
    this.timer = null;
    this.starter = null;
  }

  async tick(): Promise<JobsSummary | null> {
    if (this.running) return null;

    this.running = true;

    const summary: JobsSummary = {
      revalued: 0,
      customers_expired: 0,
      points_expired: 0,
      failed_customers: 0,
      birthday_bonuses: 0,
      profile_bonuses: 0,
      gift_cards_expired: 0,
    };

    try {
      try {
        summary.revalued = await this.accounting.revalueIfDue(null);
      } catch (error: unknown) {
        this.logger.error(`Revaluation failed: ${this.describe(error)}`);
      }

      const expiry = await this.expirePoints();

      summary.customers_expired = expiry.customers;
      summary.points_expired = expiry.points;
      summary.failed_customers = expiry.failed;

      try {
        summary.gift_cards_expired = await this.giftCards.expireDue();
      } catch (error: unknown) {
        this.logger.error(`Gift card expiry failed: ${this.describe(error)}`);
      }

      const today = new Date().toISOString().slice(0, 10);

      if (this.lastDaily !== today) {
        try {
          summary.birthday_bonuses = await this.bonus.runBirthdays();
          summary.profile_bonuses = await this.bonus.runProfileCompletion();
          this.lastDaily = today;
        } catch (error: unknown) {
          this.logger.error(`Bonus job failed: ${this.describe(error)}`);
        }
      }

      return summary;
    } finally {
      this.running = false;
    }
  }

  private describe(error: unknown): string {
    return error instanceof Error ? error.message : 'unknown error';
  }

  /*
   * Expires every lot whose date has passed. One customer = one
   * transaction: the customer row is locked first, then the lots; one
   * 'expire' ledger row, one accounting entry (per branch of the lots).
   * A customer that fails is left for the next tick, not retried in a loop.
   */
  async expirePoints(): Promise<{
    customers: number;
    points: number;
    failed: number;
  }> {
    const failed = new Set<string>();
    let customers = 0;
    let points = 0;

    for (;;) {
      const due = await this.db()('loy_point_lots')
        .withSchema(APP)
        .where('points_remaining', '>', 0)
        .whereNull('expired_at')
        .andWhere('expires_at', '<=', this.db().fn.now())
        .groupBy('customer_id')
        .orderBy('customer_id', 'asc')
        .limit(BATCH + failed.size)
        .select<{ customer_id: string }[]>('customer_id');
      const todo = due.filter((row) => !failed.has(row.customer_id));

      if (todo.length === 0) break;

      for (const row of todo) {
        try {
          const expired = await this.expireCustomer(row.customer_id);

          if (expired > 0) {
            customers += 1;
            points += expired;
          }
        } catch (error: unknown) {
          failed.add(row.customer_id);
          this.logger.error(
            `Expiry failed for customer ${row.customer_id}: ${this.describe(error)}`,
          );
        }
      }
    }

    return { customers, points, failed: failed.size };
  }

  private async expireCustomer(customerId: string): Promise<number> {
    return this.db().transaction(async (trx) => {
      await this.ledger.lockCustomer(trx, customerId);

      const lots: LotRow[] = await trx('loy_point_lots')
        .withSchema(APP)
        .where({ customer_id: customerId })
        .andWhere('points_remaining', '>', 0)
        .whereNull('expired_at')
        .andWhere('expires_at', '<=', trx.fn.now())
        .orderBy('expires_at', 'asc')
        .orderBy('id', 'asc')
        .forUpdate()
        .select<LotRow[]>('*');

      if (lots.length === 0) return 0;

      const settings = await this.settings.current(trx);
      const total = lots.reduce((sum, lot) => sum + lot.points_remaining, 0);
      const valueByBranch = new Map<string, Decimal>();
      const perBranch = new Map<string, number>();
      let value = new Decimal(0);

      for (const lot of lots) {
        const amount = new Decimal(lot.unit_value)
          .mul(lot.points_remaining)
          .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

        value = value.plus(amount);
        valueByBranch.set(
          lot.branch_id,
          (valueByBranch.get(lot.branch_id) ?? new Decimal(0)).plus(amount),
        );
        perBranch.set(
          lot.branch_id,
          (perBranch.get(lot.branch_id) ?? 0) + lot.points_remaining,
        );
      }

      const parts: AmountPart[] = [...valueByBranch].map(
        ([branchId, amount]) => ({
          branch_id: branchId,
          amount: amount.toFixed(4),
        }),
      );
      let mainBranch = lots[0].branch_id;
      let mostPoints = 0;

      for (const [branchId, branchPoints] of perBranch) {
        if (branchPoints > mostPoints) {
          mostPoints = branchPoints;
          mainBranch = branchId;
        }
      }

      const txId = newId();
      const entryId = await this.accounting.post(trx, {
        kind: 'expire',
        sourceEventId: `loy:${txId}`,
        parts,
        description: 'Loyalty points expired',
        userId: null,
        method: settings.accounting_method,
      });
      const tx = await this.ledger.insertTx(trx, {
        id: txId,
        customer_id: customerId,
        branch_id: mainBranch,
        tx_type: 'expire',
        points: -total,
        value_amount: value.negated().toFixed(4),
        idempotency_key: `expire:${txId}`,
        journal_entry_id: entryId,
        reason: 'Points reached their expiry date',
        user_id: null,
      });

      for (const lot of lots) {
        await this.ledger.applyAllocations(
          trx,
          [lot],
          [
            {
              lot_id: lot.id,
              branch_id: lot.branch_id,
              points: lot.points_remaining,
            },
          ],
          'expire',
          tx.id,
          lot.branch_id,
        );
      }

      await trx('loy_point_lots')
        .withSchema(APP)
        .whereIn(
          'id',
          lots.map((lot) => lot.id),
        )
        .update({ expired_at: trx.fn.now() });

      return total;
    });
  }
}
