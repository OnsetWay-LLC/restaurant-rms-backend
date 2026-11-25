import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../../database/database.service';
import type { SegmentRulesDto } from '../../crm/dto/crm-extra.dto';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';
import { consentActiveSql } from '../consents/consents.service';
import { isE164, isEmail, rowsOf, zonedParts } from '../common/mkt-util';
import { APP } from '../marketing.constants';
import type { AudienceType, MessageChannel } from '../marketing.constants';
import { notSuppressedSql } from '../suppressions/suppressions.service';

export interface AudienceConfig {
  segment_id?: string;
  rules?: SegmentRulesDto;
  occasion_type?: string;
  days?: number;
}

export type RecipientStatus =
  | 'eligible'
  | 'invalid_destination'
  | 'suppressed_no_consent'
  | 'suppressed_blocklist';

export interface AudienceCandidate {
  id: string;
  name: string;
  /* the channel this customer will actually be reached on */
  channel: MessageChannel;
  switched_from: MessageChannel | null;
  destination: string | null;
  status: RecipientStatus;
}

export interface AudienceResult {
  total: number;
  eligible: AudienceCandidate[];
  excluded: AudienceCandidate[];
  breakdown: Record<string, number>;
}

export interface RawCandidate {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  consent_primary: boolean;
  clear_primary: boolean;
  consent_fallback: boolean | null;
  clear_fallback: boolean | null;
}

/* days from today (y,m,d) to the next occurrence of month/day (Feb 29 -> 28) */
export function daysUntilOccasion(
  month: number,
  day: number,
  today: { y: number; m: number; d: number },
): number {
  const todayMs = Date.UTC(today.y, today.m - 1, today.d);

  for (let year = today.y; year <= today.y + 1; year += 1) {
    const dim = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const ms = Date.UTC(year, month - 1, Math.min(day, dim));

    if (ms >= todayMs) return Math.round((ms - todayMs) / 86_400_000);
  }

  return 366;
}

export function destinationFor(
  channel: MessageChannel,
  customer: { id: string; phone: string | null; email: string | null },
): string | null {
  if (channel === 'sms' || channel === 'whatsapp') {
    return isE164(customer.phone) ? customer.phone : null;
  }

  if (channel === 'email')
    return isEmail(customer.email) ? customer.email : null;

  return customer.id;
}

/*
 * Builds the audience of a campaign from CRM data. It never changes CRM
 * tables; the manual-segment rules are evaluated with the same SQL as the
 * CRM SegmentsService (copied, since that method is private).
 */
@Injectable()
export class AudienceService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly restaurant: RestaurantService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  /* same filters as crm SegmentsService.matching */
  private matching(rules: SegmentRulesDto): Knex.QueryBuilder {
    const q = this.db()('crm_customers as c')
      .withSchema(APP)
      .whereNull('c.anonymized_at')
      .whereNull('c.merged_into');

    if (rules.min_spend !== undefined)
      q.where('c.lifetime_spend', '>=', rules.min_spend);
    if (rules.max_spend !== undefined)
      q.where('c.lifetime_spend', '<=', rules.max_spend);
    if (rules.min_visits !== undefined)
      q.where('c.lifetime_orders', '>=', rules.min_visits);
    if (rules.max_visits !== undefined)
      q.where('c.lifetime_orders', '<=', rules.max_visits);

    if (rules.branch_id) {
      q.whereExists(
        this.db()('crm_customer_visits as v')
          .withSchema(APP)
          .select(this.db().raw('1'))
          .whereRaw('v.customer_id = c.id')
          .andWhere('v.branch_id', rules.branch_id)
          .andWhere('v.is_voided', false),
      );
    }

    if (rules.last_order_older_than_days !== undefined) {
      q.whereNotNull('c.last_order_at').whereRaw(
        `c.last_order_at < now() - make_interval(days => ?)`,
        [rules.last_order_older_than_days],
      );
    }

    if (rules.last_order_within_days !== undefined) {
      q.whereRaw(`c.last_order_at >= now() - make_interval(days => ?)`, [
        rules.last_order_within_days,
      ]);
    }

    if (rules.health?.length) q.whereIn('c.segment_code', rules.health);

    if (rules.vip_tier_ids?.length) {
      q.whereExists(
        this.db()('crm_customer_vip_status as vs')
          .withSchema(APP)
          .select(this.db().raw('1'))
          .whereRaw('vs.customer_id = c.id')
          .whereIn('vs.tier_id', rules.vip_tier_ids),
      );
    }

    if (rules.has_allergy !== undefined) {
      const sub = this.db()('crm_customer_preferences as p')
        .withSchema(APP)
        .select(this.db().raw('1'))
        .whereRaw('p.customer_id = c.id')
        .andWhere('p.preference_type', 'allergy');

      if (rules.has_allergy) q.whereExists(sub);
      else q.whereNotExists(sub);
    }

    return q;
  }

  private async occasionCustomerIds(
    type: string,
    days: number,
  ): Promise<string[]> {
    const tz = (await this.restaurant.getProfile()).timezone;
    const p = zonedParts(new Date(), tz);
    const rows = await this.db()('crm_customer_occasions')
      .withSchema(APP)
      .where({ occasion_type: type })
      .select<{ customer_id: string; month: number; day: number }[]>(
        'customer_id',
        'month',
        'day',
      );
    const ids = new Set<string>();

    for (const r of rows) {
      if (
        daysUntilOccasion(r.month, r.day, { y: p.y, m: p.m, d: p.d }) <= days
      ) {
        ids.add(r.customer_id);
      }
    }

    return [...ids];
  }

  /* LOY is built separately: use its lot table only when it exists */
  private async loyaltyLots(): Promise<{
    remaining: string | null;
    hasExpiredAt: boolean;
  } | null> {
    const result: unknown = await this.db().raw(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = ? AND table_name = 'loy_point_lots'`,
      [APP],
    );
    const cols = rowsOf<{ column_name: string }>(result).map(
      (r) => r.column_name,
    );

    if (!cols.includes('customer_id') || !cols.includes('expires_at'))
      return null;

    return {
      remaining:
        ['points_remaining', 'remaining_points', 'remaining'].find((c) =>
          cols.includes(c),
        ) ?? null,
      hasExpiredAt: cols.includes('expired_at'),
    };
  }

  private async base(
    type: AudienceType,
    config: AudienceConfig,
  ): Promise<{ query: Knex.QueryBuilder }> {
    if (type === 'segment') {
      if (!config.segment_id) {
        throw new UnprocessableEntityException({
          code: 'MKT_AUDIENCE_INVALID',
          message:
            'audience_config.segment_id is required for a segment audience.',
        });
      }

      const seg = await this.db()('crm_segments')
        .withSchema(APP)
        .where({ id: config.segment_id })
        .select<{ rules: SegmentRulesDto }[]>('rules')
        .first();

      if (!seg) {
        throw new NotFoundException({
          code: 'CRM_SEGMENT_NOT_FOUND',
          message: 'Segment was not found.',
        });
      }

      return { query: this.matching(seg.rules) };
    }

    if (type === 'filter') return { query: this.matching(config.rules ?? {}) };

    if (type === 'all_consented') return { query: this.matching({}) };

    if (type === 'occasion') {
      const ids = await this.occasionCustomerIds(
        config.occasion_type ?? 'birthday',
        config.days ?? 7,
      );

      return {
        query: this.matching({}).whereIn(
          'c.id',
          ids.length ? ids : ['00000000-0000-0000-0000-000000000000'],
        ),
      };
    }

    /* loyalty_expiry */
    const lots = await this.loyaltyLots();

    if (!lots) {
      throw new UnprocessableEntityException({
        code: 'MKT_AUDIENCE_UNAVAILABLE',
        message: 'The loyalty module (loy_point_lots) is not installed yet.',
      });
    }

    const bindings: (string | number)[] = [config.days ?? 30];

    if (lots.remaining) bindings.push(lots.remaining);

    return {
      query: this.matching({}).whereRaw(
        `EXISTS (SELECT 1 FROM ${APP}.loy_point_lots l
                WHERE l.customer_id = c.id
                  AND l.expires_at >= now()
                  AND l.expires_at < now() + make_interval(days => ?)
                  ${lots.hasExpiredAt ? 'AND l.expired_at IS NULL' : ''}
                  ${lots.remaining ? 'AND l.?? > 0' : ''})`,
        bindings,
      ),
    };
  }

  /*
   * Everyone the audience rule matches, split into who can be messaged and
   * who is left out (and why). BR-MKT-03/05: consent is per channel, the
   * suppression list is always checked; a customer can be reached on the
   * fallback channel when the primary one has no consent.
   */
  async resolve(
    type: AudienceType,
    config: AudienceConfig,
    channel: MessageChannel,
    fallback: MessageChannel | null,
  ): Promise<AudienceResult> {
    const { query: q } = await this.base(type, config);
    const cols: Knex.Raw[] = [
      this.db().raw(`${consentActiveSql('c')} AS consent_primary`, [channel]),
      this.db().raw(`${notSuppressedSql('c')} AS clear_primary`, [channel]),
    ];

    if (fallback) {
      cols.push(
        this.db().raw(`${consentActiveSql('c')} AS consent_fallback`, [
          fallback,
        ]),
        this.db().raw(`${notSuppressedSql('c')} AS clear_fallback`, [fallback]),
      );
    }

    const raws = (await q
      .clone()
      .select('c.id', 'c.name', 'c.phone', 'c.email', ...cols)
      .orderBy('c.id', 'asc')) as RawCandidate[];
    const eligible: AudienceCandidate[] = [];
    const excluded: AudienceCandidate[] = [];
    const breakdown: Record<string, number> = {};
    const bump = (k: string): void => {
      breakdown[k] = (breakdown[k] ?? 0) + 1;
    };

    for (const r of raws) {
      const primaryDest = destinationFor(channel, r);
      const primaryOk =
        r.consent_primary && r.clear_primary && primaryDest !== null;
      let chosen: AudienceCandidate;

      if (primaryOk) {
        chosen = {
          id: r.id,
          name: r.name,
          channel,
          switched_from: null,
          destination: primaryDest,
          status: 'eligible',
        };
      } else if (fallback) {
        const fbDest = destinationFor(fallback, r);

        if (r.consent_fallback && r.clear_fallback && fbDest !== null) {
          chosen = {
            id: r.id,
            name: r.name,
            channel: fallback,
            switched_from: channel,
            destination: fbDest,
            status: 'eligible',
          };
        } else {
          chosen = this.reject(r, channel, primaryDest);
        }
      } else {
        chosen = this.reject(r, channel, primaryDest);
      }

      if (chosen.status === 'eligible') eligible.push(chosen);
      else excluded.push(chosen);

      bump(chosen.status);
    }

    return { total: raws.length, eligible, excluded, breakdown };
  }

  private reject(
    r: RawCandidate,
    channel: MessageChannel,
    dest: string | null,
  ): AudienceCandidate {
    let status: RecipientStatus;

    if (!r.clear_primary) status = 'suppressed_blocklist';
    else if (!r.consent_primary) status = 'suppressed_no_consent';
    else status = 'invalid_destination';

    return {
      id: r.id,
      name: r.name,
      channel,
      switched_from: null,
      destination: dest,
      status,
    };
  }
}
