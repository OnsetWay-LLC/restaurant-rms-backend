import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../database/database.service';

import { RatingAlertsService } from './ratings-alerts.service';
import { APP, isUniqueViolation } from './ratings.constants';

export interface PlatformRatingPart {
  /* provider code, e.g. talabat / careem / custom_aggregator_1 */
  source_channel: string;
  /* the platform order id: ONE rating record per platform order */
  external_ref: string;
  branch_id: string;
  /* the POS order when the platform order was imported as one */
  order_id: string | null;
  scope: 'order' | 'item';
  stars: number;
  comment: string | null;
  rated_at: Date;
  verified: boolean;
  item: {
    item_id: string | null;
    item_name: string;
    external_item_ref: string;
  } | null;
}

export interface PlatformPartResult {
  rating_id: string;
  /* the part was already there (same stars): nothing changed */
  duplicate: boolean;
}

interface ExistingRating {
  id: string;
  overall_rating: number;
}

/*
 * Z1_GLUE: the sink that stores the delivery-platform ratings of N5 (dlvp_ratings
 * rows: one for the order, one per item) in the ratings module. A platform order
 * becomes ONE rtg_ratings record (source_channel = provider code, external_ref
 * = platform order id, verified_purchase) with its item ratings in
 * rtg_item_ratings. Idempotent: the same part again changes nothing; a
 * changed order rating updates the overall stars. If only an item rating
 * arrived so far, its stars stand in for the overall until the order rating
 * comes (overall_rating is mandatory). Low ratings alert like any other
 * (RatingAlertsService, once per rating and kind).
 */
@Injectable()
export class RatingPlatformPartService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly alerts: RatingAlertsService,
  ) {}

  async store(part: PlatformRatingPart): Promise<PlatformPartResult> {
    const result = await this.write(part);

    await this.alerts.evaluate(result.rating_id);

    return result;
  }

  private async write(
    part: PlatformRatingPart,
    attempt = 0,
  ): Promise<PlatformPartResult> {
    const db = this.databaseService.getConnection();

    try {
      return await db.transaction(async (trx) => {
        let existing = await trx('rtg_ratings')
          .withSchema(APP)
          .where({
            source_channel: part.source_channel,
            external_ref: part.external_ref,
          })
          .forUpdate()
          .select<ExistingRating[]>('id', 'overall_rating')
          .first();
        let duplicate = true;

        if (!existing) {
          /* a POS rating of the same order already exists (one rating per order): attach to it */
          if (part.order_id) {
            existing = await trx('rtg_ratings')
              .withSchema(APP)
              .where({ order_id: part.order_id })
              .forUpdate()
              .select<ExistingRating[]>('id', 'overall_rating')
              .first();
          }
        }

        if (!existing) {
          const inserted = await trx('rtg_ratings')
            .withSchema(APP)
            .insert({
              order_id: part.order_id,
              branch_id: part.branch_id,
              order_type: 'delivery',
              source_channel: part.source_channel,
              external_ref: part.external_ref,
              external_order_ref: part.external_ref,
              verified_purchase: part.verified,
              overall_rating: part.stars,
              comment: part.scope === 'order' ? part.comment : null,
              status: 'published',
              rated_at: part.rated_at,
            })
            .returning<{ id: string }[]>('id');

          existing = { id: inserted[0].id, overall_rating: part.stars };
          duplicate = false;
        } else if (
          part.scope === 'order' &&
          existing.overall_rating !== part.stars
        ) {
          await trx('rtg_ratings')
            .withSchema(APP)
            .where({ id: existing.id })
            .update({
              overall_rating: part.stars,
              comment: part.comment,
              rated_at: part.rated_at,
            });
          duplicate = false;
        }

        if (part.scope === 'item' && part.item) {
          const item = part.item;
          const same = await trx('rtg_item_ratings')
            .withSchema(APP)
            .where({
              rating_id: existing.id,
              external_item_ref: item.external_item_ref,
            })
            .select<{ id: string; rating: number }[]>('id', 'rating')
            .first();

          if (!same) {
            const taken = item.item_id
              ? await trx('rtg_item_ratings')
                  .withSchema(APP)
                  .where({ rating_id: existing.id, item_id: item.item_id })
                  .select<{ id: string }[]>('id')
                  .first()
              : undefined;

            await trx('rtg_item_ratings')
              .withSchema(APP)
              .insert({
                rating_id: existing.id,
                item_id: taken ? null : item.item_id,
                item_name: item.item_name.slice(0, 150),
                external_item_ref: item.external_item_ref.slice(0, 100),
                rating: part.stars,
                comment: part.comment ? part.comment.slice(0, 500) : null,
              });
            duplicate = false;
          } else if (same.rating !== part.stars) {
            await trx('rtg_item_ratings')
              .withSchema(APP)
              .where({ id: same.id })
              .update({
                rating: part.stars,
                comment: part.comment ? part.comment.slice(0, 500) : null,
              });
            duplicate = false;
          }
        }

        return { rating_id: existing.id, duplicate };
      });
    } catch (error) {
      if (isUniqueViolation(error) && attempt < 2) {
        /* two parts of the same order raced to create the record: the second one finds it now */
        return this.write(part, attempt + 1);
      }

      throw error;
    }
  }
}
