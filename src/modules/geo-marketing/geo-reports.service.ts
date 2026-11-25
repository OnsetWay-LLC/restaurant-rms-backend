import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import { rowsOf } from '../marketing/common/mkt-util';

import type { GeoReportQueryDto, ListPingsQueryDto } from './dto/geo.dto';
import { APP } from './geo.constants';

const DAY_MS = 86_400_000;

interface Count {
  key: string;
  n: string;
}

function range(q: GeoReportQueryDto): { from: Date; to: Date } {
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * DAY_MS);

  return { from, to };
}

function asNumbers(rows: Count[]): Record<string, number> {
  const out: Record<string, number> = {};

  for (const r of rows) out[r.key] = Number(r.n);

  return out;
}

/* funnel and delivery numbers; no personal data */
@Injectable()
export class GeoReportsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private async rows<T>(sql: string, params: unknown[]): Promise<T[]> {
    return rowsOf<T>(
      await this.db().raw<unknown>(sql, params as Knex.RawBinding[]),
    );
  }

  async summary(q: GeoReportQueryDto) {
    const { from, to } = range(q);
    const branch = q.branch_id ?? null;
    const offer = q.offer_id ?? null;

    const subscribers = await this.rows<{
      total: string;
      verified: string;
      linked: string;
      new_in_period: string;
    }>(
      `SELECT count(*) FILTER (WHERE erased_at IS NULL) AS total,
              count(*) FILTER (WHERE erased_at IS NULL AND phone_verified) AS verified,
              count(*) FILTER (WHERE erased_at IS NULL AND customer_id IS NOT NULL) AS linked,
              count(*) FILTER (WHERE created_at >= ? AND created_at < ?) AS new_in_period
         FROM ${APP}.mkt_geo_subscribers
        WHERE (?::uuid IS NULL OR branch_id = ?::uuid)`,
      [from, to, branch, branch],
    );
    const consents = await this.rows<Count>(
      `SELECT purpose AS key, count(*)::text AS n FROM (
         SELECT DISTINCT ON (c.subscriber_id, c.purpose) c.purpose, c.status
           FROM ${APP}.mkt_geo_consents c
           JOIN ${APP}.mkt_geo_subscribers s ON s.id = c.subscriber_id AND s.erased_at IS NULL
          WHERE (?::uuid IS NULL OR s.branch_id = ?::uuid)
          ORDER BY c.subscriber_id, c.purpose, c.seq DESC) t
        WHERE status = 'granted' GROUP BY purpose`,
      [branch, branch],
    );
    const optOuts = await this.rows<Count>(
      `SELECT source AS key, count(*)::text AS n FROM ${APP}.mkt_geo_consents
        WHERE status = 'withdrawn' AND recorded_at >= ? AND recorded_at < ? GROUP BY source`,
      [from, to],
    );
    const pings = await this.rows<Count>(
      `SELECT result AS key, count(*)::text AS n FROM ${APP}.mkt_geo_pings
        WHERE created_at >= ? AND created_at < ?
          AND (?::uuid IS NULL OR branch_id = ?::uuid)
          AND (?::uuid IS NULL OR offer_id = ?::uuid)
        GROUP BY result`,
      [from, to, branch, branch, offer, offer],
    );
    const pingPeople = await this.rows<{ n: string }>(
      `SELECT count(DISTINCT subscriber_id)::text AS n FROM ${APP}.mkt_geo_pings
        WHERE created_at >= ? AND created_at < ? AND (?::uuid IS NULL OR branch_id = ?::uuid)`,
      [from, to, branch, branch],
    );
    const deliveries = await this.rows<{
      offer_id: string;
      code: string;
      name: string;
      channel: string;
      status: string;
      n: string;
    }>(
      `SELECT d.offer_id, o.code, o.name, d.channel, d.status, count(*)::text AS n
         FROM ${APP}.mkt_geo_deliveries d
         JOIN ${APP}.mkt_geo_offers o ON o.id = d.offer_id
        WHERE d.created_at >= ? AND d.created_at < ?
          AND (?::uuid IS NULL OR d.offer_id = ?::uuid)
        GROUP BY d.offer_id, o.code, o.name, d.channel, d.status
        ORDER BY o.code`,
      [from, to, offer, offer],
    );
    const passes = await this.rows<Count>(
      `SELECT platform || ':' || mode AS key, count(*)::text AS n FROM ${APP}.mkt_geo_passes
        WHERE issued_at >= ? AND issued_at < ? GROUP BY platform, mode`,
      [from, to],
    );
    const costs = await this.rows<{ channel_costs: Record<string, string> }>(
      `SELECT channel_costs FROM ${APP}.mkt_settings WHERE id = 1`,
      [],
    );
    const unit = costs[0]?.channel_costs ?? {};
    const byOffer = new Map<
      string,
      {
        offer_id: string;
        code: string;
        name: string;
        events: number;
        paid: Record<string, number>;
        failed: number;
      }
    >();

    for (const d of deliveries) {
      const entry = byOffer.get(d.offer_id) ?? {
        offer_id: d.offer_id,
        code: d.code,
        name: d.name,
        events: 0,
        paid: {},
        failed: 0,
      };
      const n = Number(d.n);

      if (d.channel === 'inline') entry.events += n;
      else if (d.status === 'failed') entry.failed += n;
      else entry.paid[d.channel] = (entry.paid[d.channel] ?? 0) + n;

      byOffer.set(d.offer_id, entry);
    }

    let estimatedCost = 0;

    for (const o of byOffer.values()) {
      for (const [channel, n] of Object.entries(o.paid))
        estimatedCost += n * Number(unit[channel] ?? 0);
    }

    const totalSubs = Number(subscribers[0]?.total ?? 0);
    const consentCounts = asNumbers(consents);

    return {
      period: { from, to },
      subscribers: {
        total: totalSubs,
        phone_verified: Number(subscribers[0]?.verified ?? 0),
        linked_to_customer: Number(subscribers[0]?.linked ?? 0),
        new_in_period: Number(subscribers[0]?.new_in_period ?? 0),
        consents_granted: consentCounts,
        location_opt_in_rate:
          totalSubs > 0
            ? Number(
                ((consentCounts.location_offers ?? 0) / totalSubs).toFixed(4),
              )
            : 0,
        opt_outs_in_period_by_source: asNumbers(optOuts),
      },
      pings: {
        by_result: asNumbers(pings),
        unique_subscribers: Number(pingPeople[0]?.n ?? 0),
      },
      offers: [...byOffer.values()],
      passes_issued: asNumbers(passes),
      estimated_message_cost: estimatedCost.toFixed(4),
    };
  }

  async listPings(q: ListPingsQueryDto) {
    const { from, to } = range(q);
    const page = q.page ?? 1;
    const limit = q.limit ?? 50;
    const build = (): Knex.QueryBuilder => {
      const b = this.db()('mkt_geo_pings as p')
        .withSchema(APP)
        .leftJoin('branches as br', 'br.id', 'p.branch_id')
        .leftJoin('mkt_geo_offers as o', 'o.id', 'p.offer_id')
        .where('p.created_at', '>=', from)
        .where('p.created_at', '<', to);

      if (q.branch_id) void b.where('p.branch_id', q.branch_id);
      if (q.offer_id) void b.where('p.offer_id', q.offer_id);
      if (q.result) void b.where('p.result', q.result);

      return b;
    };
    const items = await build()
      .select<
        {
          id: string;
          subscriber_id: string;
          branch_code: string | null;
          offer_code: string | null;
          distance_m: number | null;
          accuracy_m: number | null;
          result: string;
          created_at: Date;
        }[]
      >(
        'p.id',
        'p.subscriber_id',
        'br.code as branch_code',
        'o.code as offer_code',
        'p.distance_m',
        'p.accuracy_m',
        'p.result',
        'p.created_at',
      )
      .orderBy('p.created_at', 'desc')
      .limit(limit)
      .offset((page - 1) * limit);
    const total = await build()
      .count<{ count: string }[]>({ count: '*' })
      .first();

    return { items, total: Number(total?.count ?? 0), page, limit };
  }
}
