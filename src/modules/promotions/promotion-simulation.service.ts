import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { DatabaseService } from '../../database/database.service';

import type { StartSimulationDto } from './dto/runtime.dto';
import { PromotionsService, channelOf } from './promotions.service';
import {
  APP,
  ENGINE_VERSION,
  notFound,
  unprocessable,
} from './promotions.common';

const MIN_DAYS = 7;
const MAX_DAYS = 180;
const MAX_ORDERS = 20000;

export interface SimulationRow {
  id: string;
  promotion_id: string;
  window_from: string;
  window_to: string;
  branch_ids: string[];
  channels: string[];
  status: string;
  progress_pct: number;
  engine_version: string;
  orders_scanned: number | null;
  eligible_orders_count: number | null;
  coverage_pct: string | null;
  estimated_discount_total: string | null;
  margin_impact_amount: string | null;
  result_json: Record<string, unknown> | null;
  error_message: string | null;
  created_at: Date;
  finished_at: Date | null;
}

export interface HistoricOrder {
  id: string;
  created_at: Date;
  order_type: string;
  branch_id: string;
}

/*
 * FR-PRM-023 — replay the promotion over past orders (7..180 days) without
 * touching them: eligible orders, coverage and the discount it would have
 * given. Runs in the background; the screen polls progress.
 */
@Injectable()
export class PromotionSimulationService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly promotions: PromotionsService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async start(
    promotionId: string,
    dto: StartSimulationDto,
    user: AuthenticatedUserContext,
  ) {
    const exists = await this.db()('prm_promotions')
      .withSchema(APP)
      .where({ id: promotionId })
      .select<{ id: string }[]>('id')
      .first();

    if (!exists)
      throw notFound('PRM_NOT_FOUND', 'The promotion was not found.');

    const days =
      (Date.parse(dto.window_to) - Date.parse(dto.window_from)) / 86_400_000 +
      1;

    if (!(days >= MIN_DAYS && days <= MAX_DAYS)) {
      throw unprocessable(
        'PRM_SIMULATION_WINDOW_INVALID',
        `The window must be between ${MIN_DAYS} and ${MAX_DAYS} days.`,
      );
    }

    const [row] = await this.db()('prm_simulations')
      .withSchema(APP)
      .insert({
        promotion_id: promotionId,
        window_from: dto.window_from,
        window_to: dto.window_to,
        branch_ids: JSON.stringify(dto.branch_ids ?? []),
        channels: JSON.stringify(dto.channels ?? []),
        engine_version: ENGINE_VERSION,
        requested_by: user.claims.sub,
      })
      .returning<{ id: string }[]>('id');

    void this.run(row.id).catch(() => undefined);

    return { id: row.id, status: 'queued' };
  }

  async list(promotionId: string) {
    const items = await this.db()('prm_simulations')
      .withSchema(APP)
      .where({ promotion_id: promotionId })
      .orderBy('created_at', 'desc')
      .limit(50)
      .select<SimulationRow[]>('*');

    return { items };
  }

  async get(promotionId: string, id: string) {
    const row = await this.db()('prm_simulations')
      .withSchema(APP)
      .where({ id, promotion_id: promotionId })
      .select<SimulationRow[]>('*')
      .first();

    if (!row)
      throw notFound('PRM_SIMULATION_NOT_FOUND', 'Simulation was not found.');

    return row;
  }

  private async run(id: string): Promise<void> {
    const db = this.db();
    const sim = await db('prm_simulations')
      .withSchema(APP)
      .where({ id })
      .select<SimulationRow[]>('*')
      .first();

    if (!sim) return;

    try {
      await db('prm_simulations')
        .withSchema(APP)
        .where({ id })
        .update({ status: 'running' });

      const q = db('pos_orders')
        .withSchema(APP)
        .whereIn('status', ['paid', 'closed'])
        .where('business_date', '>=', sim.window_from)
        .where('business_date', '<=', sim.window_to)
        .orderBy('created_at')
        .limit(MAX_ORDERS);

      if (sim.branch_ids.length > 0) q.whereIn('branch_id', sim.branch_ids);

      const orders = await q.select<HistoricOrder[]>(
        'id',
        'created_at',
        'order_type',
        'branch_id',
      );
      let scanned = 0;
      let eligible = 0;
      let total = new Decimal(0);
      const byBranch = new Map<string, Decimal>();

      for (const order of orders) {
        if (
          sim.channels.length > 0 &&
          !sim.channels.includes(channelOf(order.order_type))
        )
          continue;

        scanned += 1;

        const out = await this.promotions.evaluateOrder(db, {
          orderId: order.id,
          now: order.created_at,
          promotionId: sim.promotion_id,
          isolate: true,
          ignoreUsage: true,
          manualDiscountTotal: '0',
        });
        const hit = out.result.applied.find(
          (a) => a.promotion_id === sim.promotion_id,
        );

        if (hit) {
          eligible += 1;
          total = total.plus(hit.total_discount);
          byBranch.set(
            order.branch_id,
            (byBranch.get(order.branch_id) ?? new Decimal(0)).plus(
              hit.total_discount,
            ),
          );
        }

        if (scanned % 50 === 0) {
          await db('prm_simulations')
            .withSchema(APP)
            .where({ id })
            .update({
              progress_pct: Math.min(
                99,
                Math.floor((scanned / Math.max(orders.length, 1)) * 100),
              ),
            });
        }
      }

      await db('prm_simulations')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'completed',
          progress_pct: 100,
          orders_scanned: scanned,
          eligible_orders_count: eligible,
          coverage_pct:
            scanned > 0
              ? new Decimal(eligible).div(scanned).times(100).toFixed(4)
              : '0.0000',
          estimated_discount_total: total.toFixed(4),
          margin_impact_amount: total.toFixed(4),
          result_json: JSON.stringify({
            truncated: orders.length >= MAX_ORDERS,
            by_branch: [...byBranch.entries()].map(([branch_id, amount]) => ({
              branch_id,
              estimated_discount: amount.toFixed(4),
            })),
          }),
          finished_at: db.fn.now(),
        });
    } catch (error: unknown) {
      await db('prm_simulations')
        .withSchema(APP)
        .where({ id })
        .update({
          status: 'failed',
          error_message:
            error instanceof Error
              ? error.message.slice(0, 500)
              : 'unknown error',
          finished_at: db.fn.now(),
        });
    }
  }
}
