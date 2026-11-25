import { HttpStatus, Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import type { OrderRow } from '../pos/orders/orders.types';

import type { SubmitRatingDto } from './dto/ratings.dto';
import { RatingAlertsService } from './ratings-alerts.service';
import { RatingLinksService } from './ratings-links.service';
import { RatingSettingsService } from './ratings-settings.service';
import {
  APP,
  RATEABLE_ORDER_STATUSES,
  isUniqueViolation,
  rtgError,
} from './ratings.constants';
import type { SubmitContext, SubmitResult } from './ratings.types';

interface LineLite {
  id: string;
  item_id: string;
  name: string;
}

function clean(text: string | undefined): string | null {
  const value = (text ?? '').trim();

  return value.length > 0 ? value : null;
}

/*
 * FR-RTG-002/003/004/011: stores ONE rating per order (a unique index decides a
 * race), derives branch / waiter / time on the server, validates the per-item
 * ratings against the lines of the order, and flags repeated IP / device
 * attempts instead of counting them. The waiter is the one on the order
 * (responsible_user_id); a self-service (kiosk) order has none and a waiter
 * score for it is refused.
 */
@Injectable()
export class RatingSubmitService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: RatingSettingsService,
    private readonly links: RatingLinksService,
    private readonly alerts: RatingAlertsService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  async submit(
    ctx: SubmitContext,
    dto: SubmitRatingDto,
  ): Promise<SubmitResult> {
    let ratingId = '';

    try {
      await this.db().transaction(async (trx) => {
        const order = await trx('pos_orders')
          .withSchema(APP)
          .where({ id: ctx.order_id })
          .forUpdate()
          .select<OrderRow[]>('*')
          .first();

        if (!order) {
          throw rtgError(
            HttpStatus.NOT_FOUND,
            'POS_ORDER_NOT_FOUND',
            'Order was not found.',
          );
        }

        if (!RATEABLE_ORDER_STATUSES.includes(order.status)) {
          throw rtgError(
            HttpStatus.UNPROCESSABLE_ENTITY,
            'ORDER_NOT_CLOSED',
            'Only a finished order can be rated.',
          );
        }

        const settings = await this.settings.get(order.branch_id);

        if (!settings.enabled) {
          throw rtgError(
            HttpStatus.UNPROCESSABLE_ENTITY,
            'RATING_DISABLED',
            'Ratings are switched off for this branch.',
          );
        }

        const existing = await trx('rtg_ratings')
          .withSchema(APP)
          .where({ order_id: order.id })
          .select<{ id: string }[]>('id')
          .first();

        if (existing) {
          throw rtgError(
            HttpStatus.CONFLICT,
            'RATING_ALREADY_EXISTS',
            'This invoice has already been rated. Thank you.',
          );
        }

        const waiterUserId =
          order.order_type === 'kiosk' ? null : order.responsible_user_id;

        if (dto.waiter !== undefined && !waiterUserId) {
          throw rtgError(
            HttpStatus.UNPROCESSABLE_ENTITY,
            'RATING_WAITER_NOT_APPLICABLE',
            'This order was not served by a waiter.',
          );
        }

        const lines = await trx('pos_order_lines')
          .withSchema(APP)
          .where({ order_id: order.id, status: 'active' })
          .orderBy('line_no')
          .select<LineLite[]>('id', 'item_id', 'name');
        const lineOfItem = new Map<string, LineLite>();

        for (const line of lines) {
          if (!lineOfItem.has(line.item_id)) lineOfItem.set(line.item_id, line);
        }

        const seen = new Set<string>();

        for (const item of dto.items ?? []) {
          if (!lineOfItem.has(item.item_id) || seen.has(item.item_id)) {
            throw rtgError(
              HttpStatus.UNPROCESSABLE_ENTITY,
              'RATING_ITEM_NOT_ON_ORDER',
              'An item is not on this order (or is repeated).',
              { item_id: item.item_id },
            );
          }

          seen.add(item.item_id);
        }

        /* FR-RTG-011: more than N ratings from the same IP / device in the window = flagged */
        let status: 'published' | 'flagged' = 'published';
        let fraudScore = 0;
        const flagReasons: string[] = [];

        if (ctx.entered_by === null) {
          const since = new Date(
            Date.now() - settings.fraud_window_minutes * 60 * 1000,
          );
          const byIp = ctx.ip
            ? await this.countSince(trx, 'ip_address', ctx.ip, since)
            : 0;
          const byDevice = dto.device_fingerprint
            ? await this.countSince(
                trx,
                'device_fingerprint',
                dto.device_fingerprint,
                since,
              )
            : 0;

          if (byIp + 1 > settings.fraud_max_attempts)
            flagReasons.push('ip_repeat');
          if (byDevice + 1 > settings.fraud_max_attempts)
            flagReasons.push('device_repeat');

          if (flagReasons.length > 0) {
            status = 'flagged';
            fraudScore = Math.min(
              100,
              50 +
                10 *
                  (Math.max(byIp, byDevice) + 1 - settings.fraud_max_attempts),
            );
          }
        }

        const rows = await trx('rtg_ratings')
          .withSchema(APP)
          .insert({
            order_id: order.id,
            branch_id: order.branch_id,
            token_id: ctx.token_id,
            customer_id: ctx.customer_id ?? order.customer_id,
            waiter_user_id: waiterUserId,
            order_type: order.order_type,
            source_channel: ctx.source_channel,
            verified_purchase: true,
            overall_rating: dto.overall,
            food_rating: dto.food ?? null,
            service_rating: dto.service ?? null,
            ambiance_rating: dto.ambiance ?? null,
            waiter_rating: dto.waiter ?? null,
            comment: clean(dto.comment),
            customer_name: clean(dto.customer_name),
            customer_phone: dto.customer_phone ?? null,
            customer_email: dto.customer_email ?? null,
            status,
            fraud_score: fraudScore,
            ip_address: ctx.ip,
            device_fingerprint: dto.device_fingerprint ?? null,
            entered_by: ctx.entered_by,
          })
          .returning<{ id: string }[]>('id');

        ratingId = rows[0].id;

        for (const item of dto.items ?? []) {
          const line = lineOfItem.get(item.item_id);

          await trx('rtg_item_ratings')
            .withSchema(APP)
            .insert({
              rating_id: ratingId,
              item_id: item.item_id,
              item_name: (line?.name ?? '').slice(0, 150),
              order_line_id: line?.id ?? null,
              rating: item.rating,
              comment: clean(item.comment),
            });
        }

        for (const reason of flagReasons) {
          await trx('rtg_flags')
            .withSchema(APP)
            .insert({ rating_id: ratingId, flag_reason: reason });
        }

        if (ctx.token_id) await this.links.markUsed(trx, ctx.token_id);
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw rtgError(
          HttpStatus.CONFLICT,
          'RATING_ALREADY_EXISTS',
          'This invoice has already been rated. Thank you.',
        );
      }

      throw error;
    }

    await this.alerts.evaluate(ratingId);

    return { ok: true, rating_id: ratingId, verified_purchase: true };
  }

  private async countSince(
    trx: Knex.Transaction,
    column: 'ip_address' | 'device_fingerprint',
    value: string,
    since: Date,
  ): Promise<number> {
    const rows = await trx('rtg_ratings')
      .withSchema(APP)
      .where(column, value)
      .where('server_received_at', '>=', since)
      .select<{ n: string }[]>(trx.raw('COUNT(*)::text as n'));

    return Number(rows[0]?.n ?? 0);
  }
}
