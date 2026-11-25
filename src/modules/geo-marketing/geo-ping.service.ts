import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import { nextWindowOpen, rowsOf } from '../marketing/common/mkt-util';
import { ConsentsService } from '../marketing/consents/consents.service';
import { SuppressionsService } from '../marketing/suppressions/suppressions.service';

import type { PingDto, SimulatePingDto } from './dto/geo.dto';
import { GeoConsentService } from './geo-consent.service';
import { GeoDeliveryService } from './geo-delivery.service';
import { GeoOffersService } from './geo-offers.service';
import { GeoRateLimiter } from './geo-rate-limiter.service';
import { GeoSettingsService } from './geo-settings.service';
import { haversineMeters, startOfLocalDay } from './geo-util';
import { APP, CHANNEL_PURPOSE } from './geo.constants';
import type { PaidChannel, PingResult } from './geo.constants';
import type {
  ActiveFence,
  DeliveryOutcome,
  GeoSettingsRow,
  OfferRow,
  PingResponse,
  SubscriberRow,
} from './geo.types';

const MINUTE = 60_000;

interface MktWindow {
  window_start: string;
  window_end: string;
  blocked_dates: string[];
  freq_cap_count: number;
  freq_cap_hours: number;
}

interface Chosen {
  pingId: string;
  offer: OfferRow;
  candidates: PaidChannel[];
}

function emptyResponse(
  result: PingResult,
  retryAfter: number | null = null,
): PingResponse {
  return {
    result,
    ping_id: null,
    retry_after_seconds: retryAfter,
    branch: null,
    offer: null,
    delivered: [],
  };
}

/*
 * The geofence ping: a PWA / app that has the person's location consent
 * reports where it is; if it is near a branch the person gets the best valid
 * offer, at most once per cooldown and per day. The raw coordinates are used
 * for the distance and then thrown away (only the distance is stored).
 *
 * HONEST LIMIT: the server cannot find a phone by itself. This endpoint only
 * runs when the device sends its position (a PWA/app geofence, or the phone's
 * own Wallet pass relevance, which needs no server call at all).
 */
@Injectable()
export class GeoPingService {
  private readonly logger = new Logger(GeoPingService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: GeoSettingsService,
    private readonly offers: GeoOffersService,
    private readonly consent: GeoConsentService,
    private readonly delivery: GeoDeliveryService,
    private readonly marketingConsents: ConsentsService,
    private readonly suppressions: SuppressionsService,
    private readonly limiter: GeoRateLimiter,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private nearest(
    fences: ActiveFence[],
    lat: number,
    lng: number,
  ): { fence: ActiveFence; distance: number } | null {
    let best: { fence: ActiveFence; distance: number } | null = null;

    for (const fence of fences) {
      const distance = haversineMeters(
        lat,
        lng,
        fence.latitude,
        fence.longitude,
      );

      if (!best || distance < best.distance) best = { fence, distance };
    }

    return best;
  }

  private async mktWindow(): Promise<MktWindow> {
    const row = await this.db()('mkt_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<MktWindow[]>(
        'window_start',
        'window_end',
        this.db().raw(
          `ARRAY(SELECT to_char(d, 'YYYY-MM-DD') FROM unnest(blocked_dates) d ORDER BY d) AS blocked_dates`,
        ),
        'freq_cap_count',
        'freq_cap_hours',
      )
      .first();

    if (!row) throw new Error('mkt_settings row is missing');

    return row;
  }

  private async logPing(
    sub: SubscriberRow,
    fence: ActiveFence | null,
    distance: number | null,
    accuracy: number | undefined,
    result: PingResult,
    offerId: string | null,
    db: Knex | Knex.Transaction,
  ): Promise<string> {
    const [row] = await db('mkt_geo_pings')
      .withSchema(APP)
      .insert({
        subscriber_id: sub.id,
        branch_id: fence ? fence.branch_id : null,
        distance_m: distance === null ? null : Math.round(distance),
        accuracy_m: accuracy === undefined ? null : Math.round(accuracy),
        result,
        offer_id: offerId,
      })
      .returning<{ id: string }[]>('id');

    return row.id;
  }

  async ping(
    sub: SubscriberRow,
    dto: PingDto,
    ip: string,
  ): Promise<PingResponse> {
    const settings = await this.settings.get();

    if (!settings.enabled) {
      throw new ForbiddenException({
        code: 'GEO_DISABLED',
        message: 'Geo marketing is not enabled.',
      });
    }

    this.limiter.check(`ping-ip:${ip}`, 120, MINUTE);

    if (!(await this.consent.hasPurpose(sub.id, 'location_offers'))) {
      throw new ForbiddenException({
        code: 'GEO_LOCATION_CONSENT_REQUIRED',
        message: 'The person has not agreed to location offers.',
      });
    }

    /* atomic throttle: only one accepted ping per interval */
    const accepted = await this.db()('mkt_geo_subscribers')
      .withSchema(APP)
      .where({ id: sub.id })
      .where((w) => {
        void w
          .whereNull('last_ping_at')
          .orWhereRaw(`last_ping_at < now() - (? * interval '1 second')`, [
            settings.min_ping_interval_seconds,
          ]);
      })
      .update({
        last_ping_at: this.db().fn.now(),
        last_seen_at: this.db().fn.now(),
      });

    if (accepted === 0) {
      const elapsed = sub.last_ping_at
        ? (Date.now() - new Date(sub.last_ping_at).getTime()) / 1000
        : 0;

      return emptyResponse(
        'throttled',
        Math.max(1, Math.ceil(settings.min_ping_interval_seconds - elapsed)),
      );
    }

    const fences = await this.settings.activeFences();
    const near = this.nearest(fences, dto.latitude, dto.longitude);

    if (
      dto.accuracy_m !== undefined &&
      dto.accuracy_m > settings.min_accuracy_m
    ) {
      const id = await this.logPing(
        sub,
        null,
        null,
        dto.accuracy_m,
        'low_accuracy',
        null,
        this.db(),
      );

      return { ...emptyResponse('low_accuracy'), ping_id: id };
    }

    if (!near || near.distance > near.fence.radius_m) {
      const id = await this.logPing(
        sub,
        near ? near.fence : null,
        near ? near.distance : null,
        dto.accuracy_m,
        'outside_radius',
        null,
        this.db(),
      );

      return { ...emptyResponse('outside_radius'), ping_id: id };
    }

    const timeZone = await this.settings.timezone();
    const now = new Date();
    const branchInfo = {
      code: near.fence.code,
      name: near.fence.name,
      distance_m: Math.round(near.distance),
    };

    if (settings.respect_quiet_hours) {
      const w = await this.mktWindow();
      const closedUntil = nextWindowOpen(
        now,
        timeZone,
        w.window_start,
        w.window_end,
        w.blocked_dates,
      );

      if (closedUntil !== null) {
        const id = await this.logPing(
          sub,
          near.fence,
          near.distance,
          dto.accuracy_m,
          'quiet_hours',
          null,
          this.db(),
        );

        return {
          ...emptyResponse(
            'quiet_hours',
            Math.max(
              60,
              Math.ceil((closedUntil.getTime() - now.getTime()) / 1000),
            ),
          ),
          ping_id: id,
          branch: branchInfo,
        };
      }
    }

    /* a wallet-only offer is never pushed by a ping */
    const candidates = (
      await this.offers.eligible(
        near.fence.branch_id,
        now,
        timeZone,
        near.distance,
        near.fence.radius_m,
      )
    ).filter((o) => o.channels.some((c) => c !== 'wallet'));

    if (candidates.length === 0) {
      const id = await this.logPing(
        sub,
        near.fence,
        near.distance,
        dto.accuracy_m,
        'no_offer',
        null,
        this.db(),
      );

      return { ...emptyResponse('no_offer'), ping_id: id, branch: branchInfo };
    }

    const dayStart = startOfLocalDay(now, timeZone);
    const decision = await this.decide(
      sub,
      near.fence,
      near.distance,
      dto,
      settings,
      candidates,
      dayStart,
      now,
    );

    if ('result' in decision) {
      return {
        ...emptyResponse(decision.result, decision.retryAfter),
        ping_id: decision.pingId,
        branch: branchInfo,
      };
    }

    const delivered: DeliveryOutcome[] = [
      { channel: 'inline', status: 'returned', error_code: null },
    ];

    if (!dto.client_displays_offer && decision.candidates.length > 0) {
      const outcome = await this.sendPaid(sub, decision, settings, dayStart);

      if (outcome) delivered.push(...outcome);
    }

    const locale = sub.locale;

    return {
      result: 'offer',
      ping_id: decision.pingId,
      retry_after_seconds: null,
      branch: branchInfo,
      offer: this.offers.toPublic(decision.offer, locale),
      delivered,
    };
  }

  /*
   * Cooldown and cap decisions under a per-subscriber advisory lock, then the
   * ping and the inline offer event are written in the same transaction.
   */
  private async decide(
    sub: SubscriberRow,
    fence: ActiveFence,
    distance: number,
    dto: PingDto,
    settings: GeoSettingsRow,
    offers: OfferRow[],
    dayStart: Date,
    now: Date,
  ): Promise<
    Chosen | { result: PingResult; pingId: string; retryAfter: number | null }
  > {
    const paidPlan = await this.paidCandidates(
      sub,
      offers,
      settings,
      dayStart,
      dto.client_displays_offer === true,
    );

    return this.db().transaction(async (trx) => {
      await trx.raw(`SELECT pg_advisory_xact_lock(hashtext(?))`, [sub.id]);

      const today = await trx('mkt_geo_deliveries')
        .withSchema(APP)
        .where({ subscriber_id: sub.id, channel: 'inline' })
        .where('created_at', '>=', dayStart)
        .count<{ count: string }[]>({ count: '*' })
        .first();

      if (Number(today?.count ?? 0) >= settings.daily_cap_per_subscriber) {
        const id = await this.logPing(
          sub,
          fence,
          distance,
          dto.accuracy_m,
          'daily_cap',
          null,
          trx,
        );

        return {
          result: 'daily_cap' as PingResult,
          pingId: id,
          retryAfter: null,
        };
      }

      const last = await trx('mkt_geo_deliveries')
        .withSchema(APP)
        .where({ subscriber_id: sub.id, channel: 'inline' })
        .orderBy('created_at', 'desc')
        .select<{ created_at: Date }[]>('created_at')
        .first();

      if (last && settings.subscriber_cooldown_minutes > 0) {
        const waitMs =
          settings.subscriber_cooldown_minutes * MINUTE -
          (now.getTime() - new Date(last.created_at).getTime());

        if (waitMs > 0) {
          const id = await this.logPing(
            sub,
            fence,
            distance,
            dto.accuracy_m,
            'cooldown',
            null,
            trx,
          );

          return {
            result: 'cooldown' as PingResult,
            pingId: id,
            retryAfter: Math.ceil(waitMs / 1000),
          };
        }
      }

      let waitSeconds: number | null = null;

      for (const offer of offers) {
        const minutes =
          offer.cooldown_minutes ?? settings.offer_cooldown_minutes;
        const lastForOffer = await trx('mkt_geo_deliveries')
          .withSchema(APP)
          .where({
            subscriber_id: sub.id,
            offer_id: offer.id,
            channel: 'inline',
          })
          .orderBy('created_at', 'desc')
          .select<{ created_at: Date }[]>('created_at')
          .first();

        if (lastForOffer && minutes > 0) {
          const waitMs =
            minutes * MINUTE -
            (now.getTime() - new Date(lastForOffer.created_at).getTime());

          if (waitMs > 0) {
            const s = Math.ceil(waitMs / 1000);

            waitSeconds = waitSeconds === null ? s : Math.min(waitSeconds, s);
            continue;
          }
        }

        const pingId = await this.logPing(
          sub,
          fence,
          distance,
          dto.accuracy_m,
          'offer',
          offer.id,
          trx,
        );

        await trx('mkt_geo_deliveries').withSchema(APP).insert({
          ping_id: pingId,
          subscriber_id: sub.id,
          offer_id: offer.id,
          channel: 'inline',
          status: 'returned',
        });

        return { pingId, offer, candidates: paidPlan.get(offer.id) ?? [] };
      }

      const id = await this.logPing(
        sub,
        fence,
        distance,
        dto.accuracy_m,
        'cooldown',
        null,
        trx,
      );

      return {
        result: 'cooldown' as PingResult,
        pingId: id,
        retryAfter: waitSeconds,
      };
    });
  }

  /* paid channels each offer may use for this person (consent, suppression, provider, caps) */
  private async paidCandidates(
    sub: SubscriberRow,
    offers: OfferRow[],
    settings: GeoSettingsRow,
    dayStart: Date,
    clientDisplays: boolean,
  ): Promise<Map<string, PaidChannel[]>> {
    const plan = new Map<string, PaidChannel[]>();

    if (clientDisplays || !sub.customer_id || !sub.phone_verified || !sub.phone)
      return plan;

    const customerId = sub.customer_id;
    const allowed: PaidChannel[] = [];

    for (const channel of settings.paid_channel_order) {
      if (!(await this.consent.hasPurpose(sub.id, CHANNEL_PURPOSE[channel])))
        continue;
      if (!(await this.marketingConsents.hasConsent(customerId, channel)))
        continue;
      if (await this.suppressions.isSuppressed(customerId, channel)) continue;
      if (!(await this.delivery.activeProvider(channel))) continue;

      allowed.push(channel);
    }

    if (allowed.length === 0) return plan;
    if ((await this.paidToday(dayStart)) >= settings.daily_cap_paid_messages)
      return plan;
    if (await this.frequencyCapReached(customerId)) return plan;

    for (const offer of offers) {
      plan.set(
        offer.id,
        allowed.filter((c) => offer.channels.includes(c)),
      );
    }

    return plan;
  }

  private async paidToday(dayStart: Date): Promise<number> {
    const row = await this.db()('mkt_geo_deliveries')
      .withSchema(APP)
      .whereIn('channel', ['sms', 'whatsapp'])
      .whereIn('status', ['pending', 'sent', 'delivered'])
      .where('created_at', '>=', dayStart)
      .count<{ count: string }[]>({ count: '*' })
      .first();

    return Number(row?.count ?? 0);
  }

  /* the marketing module's frequency cap (BR-MKT-06), plus the geo messages already sent */
  private async frequencyCapReached(customerId: string): Promise<boolean> {
    const w = await this.mktWindow();

    /* 0 = no cap, like the marketing sender */
    if (w.freq_cap_count <= 0) return false;

    const result: unknown = await this.db().raw(
      `SELECT (
          (SELECT count(*) FROM ${APP}.mkt_messages m
            WHERE m.customer_id = ? AND m.message_class = 'marketing'
              AND m.status IN ('sent','delivered')
              AND m.sent_at > now() - (? * interval '1 hour'))
        + (SELECT count(*) FROM ${APP}.mkt_geo_deliveries d
             JOIN ${APP}.mkt_geo_subscribers s ON s.id = d.subscriber_id
            WHERE s.customer_id = ? AND d.channel IN ('sms','whatsapp')
              AND d.status IN ('pending','sent','delivered')
              AND d.created_at > now() - (? * interval '1 hour'))
        ) AS n`,
      [customerId, w.freq_cap_hours, customerId, w.freq_cap_hours],
    );
    const n = Number(rowsOf<{ n: string }>(result)[0]?.n ?? 0);

    return n >= w.freq_cap_count;
  }

  /* one paid message, first working channel wins */
  private async sendPaid(
    sub: SubscriberRow,
    chosen: Chosen,
    settings: GeoSettingsRow,
    dayStart: Date,
  ): Promise<DeliveryOutcome[]> {
    const out: DeliveryOutcome[] = [];

    if (!sub.phone) return out;

    const name = await this.settings.restaurantName();
    const optout = await this.delivery.optoutUrl(sub.id);
    const body = this.delivery.offerText(
      sub.locale,
      chosen.offer,
      name,
      optout,
    );

    for (const channel of chosen.candidates) {
      if ((await this.paidToday(dayStart)) >= settings.daily_cap_paid_messages)
        break;

      const [row] = await this.db()('mkt_geo_deliveries')
        .withSchema(APP)
        .insert({
          ping_id: chosen.pingId,
          subscriber_id: sub.id,
          offer_id: chosen.offer.id,
          channel,
          status: 'pending',
        })
        .returning<{ id: string }[]>('id');
      const sent = await this.delivery.sendText(
        channel,
        sub.phone,
        body,
        sub.customer_id,
      );

      await this.db()('mkt_geo_deliveries')
        .withSchema(APP)
        .where({ id: row.id })
        .update({
          status: sent.ok ? sent.status : 'failed',
          provider_code: sent.provider_code,
          provider_message_id: sent.provider_message_id,
          error_code: sent.error_code,
          updated_at: this.db().fn.now(),
        });
      out.push({
        channel,
        status: sent.ok ? sent.status : 'failed',
        error_code: sent.error_code,
      });

      if (sent.ok) break;

      /* the carrier says the person already opted out of this sender */
      if (sent.error_code === 'RECIPIENT_OPTED_OUT') {
        await this.consent.optOut(sub, [channel], 'provider_optout');
      }

      if (sent.auth_error) {
        this.logger.warn(
          `geo offer: provider ${sent.provider_code ?? '?'} rejected its credentials`,
        );
      }
    }

    return out;
  }

  /* admin: which offers would a person at this distance get right now (no writes, no person) */
  async simulate(dto: SimulatePingDto) {
    const settings = await this.settings.get();
    const fence = await this.settings.activeFenceById(dto.branch_id);

    if (!fence) {
      return {
        in_range: false,
        reason: 'branch_not_an_active_fence',
        offers: [] as OfferRow[],
      };
    }

    if (dto.distance_m > fence.radius_m) {
      return {
        in_range: false,
        reason: 'outside_radius',
        radius_m: fence.radius_m,
        offers: [] as OfferRow[],
      };
    }

    const timeZone = await this.settings.timezone();
    const offers = await this.offers.eligible(
      fence.branch_id,
      new Date(),
      timeZone,
      dto.distance_m,
      fence.radius_m,
    );

    return {
      in_range: true,
      enabled: settings.enabled,
      radius_m: fence.radius_m,
      offers,
    };
  }
}
