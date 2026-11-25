import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { DataScope } from '../../../auth/authorization/data-scope';
import { DatabaseService } from '../../../database/database.service';
import { first, many, S } from '../delivery.db';
import { applyScope, fail, pageOf } from '../ops/ops.common';
import type { Page } from '../ops/ops.common';

import type { ListRatingsQueryDto, ManualRatingDto } from './dto/plat.dto';
import type { NormalizedRating } from './plat.types';

/*
 * Hook for the RTG module (N4_RET_RTG). When its service exists, bind an
 * implementation to PLATFORM_RATING_SINK and the stored platform ratings are
 * pushed there (idempotent by `id`). Until then they live in dlvp_ratings.
 */
export interface PlatformRatingForSink {
  id: string;
  provider_id: string;
  branch_id: string | null;
  platform_order_id: string | null;
  external_order_id: string;
  scope: 'order' | 'item';
  menu_item_id: string | null;
  item_code: string;
  stars: number;
  comment: string | null;
  rated_at: Date;
  verified: boolean;
}

export interface PlatformRatingSink {
  /* returns the id of the record in the RTG module (or null) */
  push(rating: PlatformRatingForSink): Promise<string | null>;
}

export const PLATFORM_RATING_SINK = Symbol('DLV_PLATFORM_RATING_SINK');

export interface RatingRow extends PlatformRatingForSink {
  item_name: string | null;
  rtg_synced_at: Date | null;
  rtg_ref: string | null;
  [key: string]: unknown;
}

export interface IngestRatingResult {
  inserted: number;
  duplicates: number;
  order_known: boolean;
}

export interface RatingSummary {
  overall: { count: number; average: string | null };
  by_branch: { branch_id: string | null; count: number; average: string }[];
  by_item: {
    menu_item_id: string | null;
    item_code: string;
    item_name: string | null;
    count: number;
    average: string;
  }[];
  low_ratings: number;
}

export const LOW_STARS = 2;

@Injectable()
export class PlatRatingsService {
  private readonly logger = new Logger(PlatRatingsService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    @Optional()
    @Inject(PLATFORM_RATING_SINK)
    private readonly sink?: PlatformRatingSink,
  ) {}

  private get db(): Knex {
    return this.databaseService.getConnection();
  }

  /* shared by the webhook handler and the manual entry */
  async ingest(
    providerId: string,
    externalOrderId: string,
    rating: NormalizedRating,
    raw: Record<string, unknown> | null,
  ): Promise<IngestRatingResult> {
    const order = await first<{ id: string; branch_id: string }>(
      this.db
        .from(`${S}.dlv_platform_orders`)
        .select('id', 'branch_id')
        .where({ provider_id: providerId, external_order_id: externalOrderId }),
    );
    const base = {
      provider_id: providerId,
      branch_id: order?.branch_id ?? null,
      platform_order_id: order?.id ?? null,
      external_order_id: externalOrderId,
      rated_at: rating.rated_at,
      verified: order !== undefined,
      raw: raw ? JSON.stringify(raw) : null,
    };
    let inserted = 0;
    let duplicates = 0;
    const put = async (row: Record<string, unknown>): Promise<void> => {
      const done = await this.db('dlvp_ratings')
        .withSchema(S)
        .insert({ ...base, ...row })
        .onConflict(['provider_id', 'external_order_id', 'scope', 'item_code'])
        .ignore()
        .returning<{ id: string }[]>('id');

      if (done.length > 0) inserted += 1;
      else duplicates += 1;
    };

    if (rating.order_stars !== null) {
      await put({
        scope: 'order',
        item_code: '',
        stars: rating.order_stars,
        comment: rating.comment,
      });
    }

    for (const item of rating.items) {
      await put({
        scope: 'item',
        item_code: item.code,
        item_name: item.name,
        menu_item_id: await this.menuItemOf(
          providerId,
          order?.branch_id ?? null,
          item.code,
        ),
        stars: item.stars,
        comment: item.comment,
      });
    }

    if (inserted > 0) await this.syncPending(50);

    return { inserted, duplicates, order_known: order !== undefined };
  }

  /* the menu item behind a platform item code (single, plain mappings only) */
  private async menuItemOf(
    providerId: string,
    branchId: string | null,
    code: string,
  ): Promise<string | null> {
    const rows = await many<{
      branch_id: string | null;
      menu_item_id: string | null;
      n: string;
    }>(
      this.db
        .from(`${S}.dlv_menu_mappings as m`)
        .join(`${S}.dlv_menu_mapping_items as i`, 'i.mapping_id', 'm.id')
        .select(
          'm.branch_id',
          this.db.raw('min(i.menu_item_id::text) as menu_item_id'),
          this.db.raw('count(*) as n'),
        )
        .where({
          'm.provider_id': providerId,
          'm.kind': 'item',
          'm.status': 'active',
          'm.provider_code': code,
        })
        .where((w) => {
          if (branchId)
            void w.where('m.branch_id', branchId).orWhereNull('m.branch_id');
          else void w.whereNull('m.branch_id');
        })
        .groupBy('m.id', 'm.branch_id'),
    );
    const own =
      rows.find((r) => r.branch_id !== null && branchId !== null) ?? rows[0];

    return own && Number(own.n) === 1 ? own.menu_item_id : null;
  }

  async createManual(dto: ManualRatingDto) {
    const order = await first<{ id: string }>(
      this.db.from(`${S}.dlv_platform_orders`).select('id').where({
        provider_id: dto.provider_id,
        external_order_id: dto.external_order_id,
      }),
    );

    if (!order) {
      throw new NotFoundException({
        code: 'DLV_PLATFORM_ORDER_NOT_FOUND',
        message:
          'Platform order was not found. Ratings are only taken for known orders.',
      });
    }

    if (dto.order_stars === undefined && (dto.items ?? []).length === 0) {
      fail(
        'DLV_PLAT_RATING_EMPTY',
        'Send order_stars or at least one item rating.',
      );
    }

    return this.ingest(
      dto.provider_id,
      dto.external_order_id,
      {
        order_stars: dto.order_stars ?? null,
        comment: dto.comment ?? null,
        rated_at: new Date(),
        items: (dto.items ?? []).map((i) => ({
          code: i.code,
          name: null,
          stars: i.stars,
          comment: i.comment ?? null,
        })),
      },
      null,
    );
  }

  async list(
    query: ListRatingsQueryDto,
    scope: DataScope,
  ): Promise<Page<RatingRow & { is_low: boolean }>> {
    const { page, limit, offset } = pageOf(query.page, query.limit);
    const base = this.db.from(`${S}.dlvp_ratings as r`);

    applyScope(base, scope, 'r.branch_id');
    this.filters(base, query);

    const total = await first<{ count: string }>(
      base.clone().count('r.id as count'),
    );
    const items = await many<RatingRow>(
      base
        .clone()
        .select('r.*')
        .orderBy('r.rated_at', 'desc')
        .limit(limit)
        .offset(offset),
    );

    return {
      items: items.map((r) => ({ ...r, is_low: r.stars <= LOW_STARS })),
      total: Number(total?.count ?? 0),
      page,
      limit,
    };
  }

  private filters(base: Knex.QueryBuilder, query: ListRatingsQueryDto): void {
    if (query.provider_id) void base.where('r.provider_id', query.provider_id);
    if (query.branch_id) void base.where('r.branch_id', query.branch_id);
    if (query.scope) void base.where('r.scope', query.scope);
    if (query.max_stars) void base.where('r.stars', '<=', query.max_stars);
    if (query.from)
      void base.where('r.rated_at', '>=', `${query.from}T00:00:00Z`);
    if (query.to) void base.where('r.rated_at', '<=', `${query.to}T23:59:59Z`);
  }

  async summary(
    query: ListRatingsQueryDto,
    scope: DataScope,
  ): Promise<RatingSummary> {
    const make = (): Knex.QueryBuilder => {
      const q = this.db.from(`${S}.dlvp_ratings as r`);

      applyScope(q, scope, 'r.branch_id');
      this.filters(q, query);

      return q;
    };
    const overall = await first<{ n: string; avg: string | null }>(
      make().where('r.scope', 'order').count('r.id as n').avg('r.stars as avg'),
    );
    const byBranch = await many<{
      branch_id: string | null;
      n: string;
      avg: string;
    }>(
      make()
        .where('r.scope', 'order')
        .select('r.branch_id')
        .count('r.id as n')
        .avg('r.stars as avg')
        .groupBy('r.branch_id'),
    );
    const byItem = await many<{
      menu_item_id: string | null;
      item_code: string;
      item_name: string | null;
      n: string;
      avg: string;
    }>(
      make()
        .where('r.scope', 'item')
        .select(
          'r.menu_item_id',
          'r.item_code',
          this.db.raw('max(r.item_name) as item_name'),
        )
        .count('r.id as n')
        .avg('r.stars as avg')
        .groupBy('r.menu_item_id', 'r.item_code')
        .orderBy('avg', 'asc')
        .limit(100),
    );
    const low = await first<{ n: string }>(
      make().where('r.stars', '<=', LOW_STARS).count('r.id as n'),
    );
    const fixed = (v: string | null): string =>
      v === null ? '0.00' : Number(v).toFixed(2);

    return {
      overall: {
        count: Number(overall?.n ?? 0),
        average: overall?.avg ? fixed(overall.avg) : null,
      },
      by_branch: byBranch.map((b) => ({
        branch_id: b.branch_id,
        count: Number(b.n),
        average: fixed(b.avg),
      })),
      by_item: byItem.map((i) => ({
        menu_item_id: i.menu_item_id,
        item_code: i.item_code,
        item_name: i.item_name,
        count: Number(i.n),
        average: fixed(i.avg),
      })),
      low_ratings: Number(low?.n ?? 0),
    };
  }

  /* Z1_GLUE: switch glue_settings.rating_sink_enabled (default on; on when the row cannot be read) */
  private async sinkEnabled(): Promise<boolean> {
    try {
      const row = await first<{ rating_sink_enabled: boolean }>(
        this.db
          .from(`${S}.glue_settings`)
          .select('rating_sink_enabled')
          .where({ id: 1 }),
      );

      return row?.rating_sink_enabled ?? true;
    } catch {
      return true;
    }
  }

  /* pushes unsynced ratings to the RTG sink (when one is bound) */
  async syncPending(
    limit = 100,
  ): Promise<{ synced: number; pending: number; sink_bound: boolean }> {
    const pendingNow = async (): Promise<number> => {
      const n = await first<{ n: string }>(
        this.db
          .from(`${S}.dlvp_ratings`)
          .count('id as n')
          .whereNull('rtg_synced_at'),
      );

      return Number(n?.n ?? 0);
    };

    if (!this.sink || !(await this.sinkEnabled()))
      return { synced: 0, pending: await pendingNow(), sink_bound: false };

    const rows = await many<RatingRow>(
      this.db
        .from(`${S}.dlvp_ratings`)
        .select('*')
        .whereNull('rtg_synced_at')
        .orderBy('created_at')
        .limit(limit),
    );
    let synced = 0;

    for (const row of rows) {
      try {
        const ref = await this.sink.push(row);

        await this.db('dlvp_ratings')
          .withSchema(S)
          .where({ id: row.id })
          .update({ rtg_synced_at: new Date(), rtg_ref: ref });
        synced += 1;
      } catch (error) {
        this.logger.warn(
          `Rating ${row.id} was not synced: ${error instanceof Error ? error.message : 'unknown'}`,
        );
      }
    }

    return { synced, pending: await pendingNow(), sink_bound: true };
  }
}
