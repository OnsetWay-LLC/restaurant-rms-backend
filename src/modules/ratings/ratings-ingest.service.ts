import { HttpStatus, Injectable } from '@nestjs/common';

import { DatabaseService } from '../../database/database.service';
import type { OrderRow } from '../pos/orders/orders.types';

import type { PlatformRatingDto } from './dto/ratings.dto';
import { RatingAlertsService } from './ratings-alerts.service';
import { APP, isUniqueViolation, rtgError } from './ratings.constants';

export interface IngestResult {
  rating_id: string;
  duplicate: boolean;
}

function clean(text: string | undefined): string | null {
  const value = (text ?? '').trim();

  return value.length > 0 ? value : null;
}

/*
 * Ratings that come from delivery platforms (Talabat, Careem, custom_aggregator_1 ...).
 * N5_DLV_PLAT calls `RatingIngestService.ingest(...)` (exported by RatingsModule)
 * for each rating of an order and for each item of that order. Idempotent on
 * (source_channel, external_ref): a second call returns the first rating with
 * duplicate = true. No fraud scoring (the platform vouches for the customer);
 * low ratings alert exactly like the others.
 */
@Injectable()
export class RatingIngestService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly alerts: RatingAlertsService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async ingest(dto: PlatformRatingDto): Promise<IngestResult> {
    const existing = await this.find(dto.source_channel, dto.external_ref);

    if (existing) return { rating_id: existing, duplicate: true };

    const branch = await this.db()('branches')
      .withSchema(APP)
      .where({ id: dto.branch_id })
      .select<{ id: string }[]>('id')
      .first();

    if (!branch) {
      throw rtgError(
        HttpStatus.NOT_FOUND,
        'BRANCH_NOT_FOUND',
        'Branch was not found.',
      );
    }

    let order: OrderRow | undefined;

    if (dto.order_id) {
      order = await this.db()('pos_orders')
        .withSchema(APP)
        .where({ id: dto.order_id })
        .select<OrderRow[]>('*')
        .first();

      if (!order) {
        throw rtgError(
          HttpStatus.NOT_FOUND,
          'POS_ORDER_NOT_FOUND',
          'Order was not found.',
        );
      }

      if (order.branch_id !== dto.branch_id) {
        throw rtgError(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'RATING_BRANCH_MISMATCH',
          'The order belongs to another branch.',
        );
      }
    }

    let ratingId = '';

    try {
      await this.db().transaction(async (trx) => {
        const rows = await trx('rtg_ratings')
          .withSchema(APP)
          .insert({
            order_id: order?.id ?? null,
            branch_id: dto.branch_id,
            customer_id: order?.customer_id ?? null,
            waiter_user_id: null,
            order_type: order?.order_type ?? 'delivery',
            source_channel: dto.source_channel,
            external_ref: dto.external_ref,
            external_order_ref: dto.external_order_ref ?? null,
            verified_purchase: !!order || !!dto.external_order_ref,
            overall_rating: dto.overall,
            food_rating: dto.food ?? null,
            service_rating: dto.service ?? null,
            comment: clean(dto.comment),
            customer_name: clean(dto.customer_name),
            status: 'published',
            rated_at: dto.rated_at ? new Date(dto.rated_at) : new Date(),
          })
          .returning<{ id: string }[]>('id');

        ratingId = rows[0].id;

        const seen = new Set<string>();

        for (const item of dto.items ?? []) {
          let itemId: string | null = null;

          if (item.item_id) {
            const found = await trx('mnu_items')
              .withSchema(APP)
              .where({ id: item.item_id })
              .select<{ id: string }[]>('id')
              .first();

            itemId = found?.id ?? null;
          }

          if (itemId) {
            if (seen.has(itemId)) continue;

            seen.add(itemId);
          }

          await trx('rtg_item_ratings')
            .withSchema(APP)
            .insert({
              rating_id: ratingId,
              item_id: itemId,
              item_name: item.item_name.slice(0, 150),
              external_item_ref: item.external_item_ref ?? null,
              rating: item.rating,
              comment: clean(item.comment),
            });
        }
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const again =
          (await this.find(dto.source_channel, dto.external_ref)) ??
          (dto.order_id ? await this.findByOrder(dto.order_id) : null);

        if (again) return { rating_id: again, duplicate: true };
      }

      throw error;
    }

    await this.alerts.evaluate(ratingId);

    return { rating_id: ratingId, duplicate: false };
  }

  private async find(channel: string, ref: string): Promise<string | null> {
    const row = await this.db()('rtg_ratings')
      .withSchema(APP)
      .where({ source_channel: channel, external_ref: ref })
      .select<{ id: string }[]>('id')
      .first();

    return row?.id ?? null;
  }

  private async findByOrder(orderId: string): Promise<string | null> {
    const row = await this.db()('rtg_ratings')
      .withSchema(APP)
      .where({ order_id: orderId })
      .select<{ id: string }[]>('id')
      .first();

    return row?.id ?? null;
  }
}
