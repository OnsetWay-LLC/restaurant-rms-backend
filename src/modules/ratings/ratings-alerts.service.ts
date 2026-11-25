import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../database/database.service';
import { NotificationsService } from '../notifications/notifications.service';

import { RatingSettingsService } from './ratings-settings.service';
import { APP } from './ratings.constants';
import type { Axis } from './ratings.constants';
import type { ItemRatingRow, RatingRow } from './ratings.types';

/*
 * FR-RTG-008: an instant notification to every holder of rtg.alert.receive in
 * the branch when a PUBLISHED rating is at or under the branch threshold (flagged
 * ratings are checked again when a moderator publishes them). One alert per
 * rating and kind (rtg_alerts unique key), so a retry never notifies twice.
 */
@Injectable()
export class RatingAlertsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: RatingSettingsService,
    private readonly notifications: NotificationsService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  lowestAxis(rating: RatingRow): Axis | null {
    const values: [Axis, number | null][] = [
      ['food', rating.food_rating],
      ['service', rating.service_rating],
      ['ambiance', rating.ambiance_rating],
      ['waiter', rating.waiter_rating],
    ];
    let lowest: Axis | null = null;
    let min = 6;

    for (const [axis, value] of values) {
      if (value !== null && value < min) {
        min = value;
        lowest = axis;
      }
    }

    return lowest;
  }

  async evaluate(ratingId: string): Promise<void> {
    const rating = await this.db()('rtg_ratings')
      .withSchema(APP)
      .where({ id: ratingId })
      .select<RatingRow[]>('*')
      .first();

    if (!rating || rating.status !== 'published') return;

    const settings = await this.settings.get(rating.branch_id);

    if (!settings.alert_enabled) return;

    const order = rating.order_id
      ? await this.db()('pos_orders')
          .withSchema(APP)
          .where({ id: rating.order_id })
          .select<{ daily_no: number }[]>('daily_no')
          .first()
      : undefined;

    if (rating.overall_rating <= settings.low_threshold) {
      const waiter = rating.waiter_user_id
        ? await this.db()('sec_users')
            .withSchema(APP)
            .where({ id: rating.waiter_user_id })
            .select<{ full_name: string }[]>('full_name')
            .first()
        : undefined;
      const axis = this.lowestAxis(rating);
      const inserted = await this.db()('rtg_alerts')
        .withSchema(APP)
        .insert({
          rating_id: rating.id,
          branch_id: rating.branch_id,
          kind: 'overall',
          severity: 'critical',
          lowest_axis: axis,
          summary: `Rating ${rating.overall_rating}/5${
            order ? ` on order #${order.daily_no}` : ''
          }`,
        })
        .onConflict(['rating_id', 'kind'])
        .ignore()
        .returning<{ id: string }[]>('id');

      if (inserted.length > 0) {
        await this.notifications.notifySafe({
          type: 'rtg.low_rating',
          params: {
            order_no: order?.daily_no ?? null,
            overall: rating.overall_rating,
            lowest_axis: axis,
            waiter_name: waiter?.full_name ?? null,
            channel: rating.source_channel,
            comment: rating.comment ? rating.comment.slice(0, 160) : null,
          },
          entity: {
            kind: 'rtg_rating',
            id: rating.id,
            label: order ? `#${order.daily_no}` : rating.source_channel,
          },
          branchId: rating.branch_id,
          recipients: {
            permissions: [
              { code: 'rtg.alert.receive', branchId: rating.branch_id },
            ],
          },
          dedupeKey: `rtg_low:${rating.id}`,
        });
      }
    }

    const items = await this.db()('rtg_item_ratings')
      .withSchema(APP)
      .where({ rating_id: rating.id })
      .where('rating', '<=', settings.item_low_threshold)
      .select<ItemRatingRow[]>('*');

    if (items.length > 0) {
      const names = items
        .map((i) => i.item_name)
        .join(', ')
        .slice(0, 250);
      const inserted = await this.db()('rtg_alerts')
        .withSchema(APP)
        .insert({
          rating_id: rating.id,
          branch_id: rating.branch_id,
          kind: 'item',
          severity: 'warning',
          lowest_axis: null,
          summary: `Low item rating: ${names}`.slice(0, 300),
        })
        .onConflict(['rating_id', 'kind'])
        .ignore()
        .returning<{ id: string }[]>('id');

      if (inserted.length > 0) {
        await this.notifications.notifySafe({
          type: 'rtg.low_item_rating',
          params: {
            order_no: order?.daily_no ?? null,
            items: items.map((i) => ({ name: i.item_name, rating: i.rating })),
          },
          entity: {
            kind: 'rtg_rating',
            id: rating.id,
            label: order ? `#${order.daily_no}` : rating.source_channel,
          },
          branchId: rating.branch_id,
          recipients: {
            permissions: [
              { code: 'rtg.alert.receive', branchId: rating.branch_id },
            ],
          },
          dedupeKey: `rtg_low_item:${rating.id}`,
        });
      }
    }
  }

  async list(branchId: string | null, limit: number) {
    const q = this.db()('rtg_alerts as a')
      .withSchema(APP)
      .join('rtg_ratings as r', 'r.id', 'a.rating_id')
      .orderBy('a.created_at', 'desc')
      .limit(limit);

    if (branchId) void q.where('a.branch_id', branchId);

    return q.select<
      {
        id: string;
        rating_id: string;
        branch_id: string;
        kind: string;
        severity: string;
        lowest_axis: string | null;
        summary: string;
        created_at: Date;
        overall_rating: number;
      }[]
    >(
      'a.id',
      'a.rating_id',
      'a.branch_id',
      'a.kind',
      'a.severity',
      'a.lowest_axis',
      'a.summary',
      'a.created_at',
      'r.overall_rating',
    );
  }
}
