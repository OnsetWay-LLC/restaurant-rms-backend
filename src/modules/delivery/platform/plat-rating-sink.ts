import { Injectable } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { RatingPlatformPartService } from '../../ratings/ratings-platform-part.service';
import { first, many, S } from '../delivery.db';

import type {
  PlatformRatingForSink,
  PlatformRatingSink,
} from './plat-ratings.service';

/*
 * Z1_GLUE: the binding of PLATFORM_RATING_SINK (N5) to the ratings module (N4).
 * A pending dlvp_ratings row becomes (a part of) the rtg_ratings record of the
 * platform order: channel = provider code, external_ref = platform order id,
 * item rows become rtg_item_ratings. Idempotent, so the retry after a failed
 * sync never duplicates. Throws (the row stays pending and is retried by the
 * job) when the rating has no branch and the provider serves several.
 */
@Injectable()
export class RtgPlatformRatingSink implements PlatformRatingSink {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly parts: RatingPlatformPartService,
  ) {}

  async push(
    rating: PlatformRatingForSink & { item_name?: string | null },
  ): Promise<string | null> {
    const db = this.databaseService.getConnection();
    const provider = await first<{ code: string }>(
      db
        .from(`${S}.dlv_providers`)
        .select('code')
        .where({ id: rating.provider_id }),
    );
    const channel = (provider?.code ?? 'platform')
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '_')
      .replace(/^[^a-z]+/, 'p')
      .slice(0, 30);
    let branchId = rating.branch_id;

    if (!branchId) {
      const links = await many<{ branch_id: string }>(
        db
          .from(`${S}.dlv_provider_branches`)
          .select('branch_id')
          .where({ provider_id: rating.provider_id, is_active: true }),
      );

      if (links.length !== 1) {
        throw new Error(
          'The platform order is unknown and the provider serves several branches: the rating has no branch yet.',
        );
      }

      branchId = links[0].branch_id;
    }

    const isItem = rating.scope === 'item';
    const stored = await this.parts.store({
      source_channel: channel,
      external_ref: rating.external_order_id.slice(0, 100),
      branch_id: branchId,
      order_id: null,
      scope: rating.scope,
      stars: rating.stars,
      comment: rating.comment,
      rated_at: rating.rated_at,
      verified: rating.verified,
      item: isItem
        ? {
            item_id: rating.menu_item_id,
            item_name: rating.item_name ?? rating.item_code,
            external_item_ref: rating.item_code,
          }
        : null,
    });

    return stored.rating_id;
  }
}
