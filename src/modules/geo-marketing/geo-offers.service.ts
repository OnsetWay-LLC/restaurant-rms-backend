import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../auth/authenticated-user.types';
import { DatabaseService } from '../../database/database.service';

import type { CreateOfferDto, UpdateOfferDto } from './dto/geo.dto';
import { localClock } from './geo-util';
import { APP } from './geo.constants';
import type { OfferRow, PublicOffer } from './geo.types';

function isUnique(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505';
}

/*
 * The offers shown near a branch. An offer is OFF until an admin activates
 * it. Selection (valid dates, weekdays, time window, radius, branch) is
 * here; cooldown and caps are applied by the ping service.
 */
@Injectable()
export class GeoOffersService {
  constructor(private readonly databaseService: DatabaseService) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  private assertRules(
    from: Date | string | null,
    to: Date | string | null,
    timeFrom: string | null,
    timeTo: string | null,
  ): void {
    if (from && to && new Date(from).getTime() >= new Date(to).getTime()) {
      throw new UnprocessableEntityException({
        code: 'GEO_OFFER_DATES_INVALID',
        message: 'valid_from must be before valid_to.',
      });
    }

    if (
      (timeFrom === null) !== (timeTo === null) ||
      (timeFrom !== null && timeTo !== null && timeFrom >= timeTo)
    ) {
      throw new UnprocessableEntityException({
        code: 'GEO_OFFER_TIME_WINDOW_INVALID',
        message:
          'Send time_from and time_to together, with time_from earlier than time_to.',
      });
    }
  }

  async list(activeOnly = false): Promise<{ items: OfferRow[] }> {
    const q = this.db()('mkt_geo_offers')
      .withSchema(APP)
      .select<OfferRow[]>('*');

    if (activeOnly) void q.where({ is_active: true });

    return {
      items: await q.orderBy([
        { column: 'priority' },
        { column: 'created_at', order: 'desc' },
      ]),
    };
  }

  async get(id: string): Promise<OfferRow> {
    const row = await this.db()('mkt_geo_offers')
      .withSchema(APP)
      .where({ id })
      .select<OfferRow[]>('*')
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'GEO_OFFER_NOT_FOUND',
        message: 'Offer was not found.',
      });
    }

    return row;
  }

  async create(
    dto: CreateOfferDto,
    user: AuthenticatedUserContext,
  ): Promise<OfferRow> {
    this.assertRules(
      dto.valid_from ?? null,
      dto.valid_to ?? null,
      dto.time_from ?? null,
      dto.time_to ?? null,
    );

    try {
      const [row] = await this.db()('mkt_geo_offers')
        .withSchema(APP)
        .insert({
          code: dto.code,
          name: dto.name,
          title_ar: dto.title_ar,
          title_en: dto.title_en,
          body_ar: dto.body_ar,
          body_en: dto.body_en,
          branch_id: dto.branch_id ?? null,
          coupon_code: dto.coupon_code ?? null,
          link_url: dto.link_url ?? null,
          radius_m: dto.radius_m ?? null,
          valid_from: dto.valid_from ?? null,
          valid_to: dto.valid_to ?? null,
          days_of_week: dto.days_of_week ?? null,
          time_from: dto.time_from ?? null,
          time_to: dto.time_to ?? null,
          channels: JSON.stringify(
            dto.channels ?? ['inline', 'wallet', 'whatsapp', 'sms'],
          ),
          priority: dto.priority ?? 100,
          cooldown_minutes: dto.cooldown_minutes ?? null,
          is_active: dto.is_active ?? false,
          created_by: user.claims.sub,
        })
        .returning<OfferRow[]>('*');

      return row;
    } catch (error: unknown) {
      if (isUnique(error)) {
        throw new ConflictException({
          code: 'GEO_OFFER_CODE_EXISTS',
          message: 'This offer code is already used.',
        });
      }

      throw error;
    }
  }

  async update(
    id: string,
    dto: UpdateOfferDto,
    user: AuthenticatedUserContext,
  ): Promise<OfferRow> {
    const before = await this.get(id);
    const clear = new Set(dto.clear ?? []);
    const patch: Record<string, unknown> = {
      updated_at: this.db().fn.now(),
      updated_by: user.claims.sub,
    };
    const plain = [
      'name',
      'title_ar',
      'title_en',
      'body_ar',
      'body_en',
      'branch_id',
      'coupon_code',
      'link_url',
      'radius_m',
      'valid_from',
      'valid_to',
      'days_of_week',
      'time_from',
      'time_to',
      'priority',
      'cooldown_minutes',
    ] as const;

    for (const key of plain) {
      const value = dto[key];

      if (value !== undefined) patch[key] = value;
    }

    if (dto.channels !== undefined)
      patch.channels = JSON.stringify(dto.channels);

    for (const key of [
      'branch_id',
      'coupon_code',
      'link_url',
      'radius_m',
      'valid_from',
      'valid_to',
      'days_of_week',
      'cooldown_minutes',
    ]) {
      if (clear.has(key)) patch[key] = null;
    }

    if (clear.has('time_window')) {
      patch.time_from = null;
      patch.time_to = null;
    }

    const next = {
      from:
        'valid_from' in patch
          ? (patch.valid_from as string | null)
          : before.valid_from,
      to:
        'valid_to' in patch
          ? (patch.valid_to as string | null)
          : before.valid_to,
      timeFrom:
        'time_from' in patch
          ? (patch.time_from as string | null)
          : before.time_from,
      timeTo:
        'time_to' in patch ? (patch.time_to as string | null) : before.time_to,
    };

    this.assertRules(next.from, next.to, next.timeFrom, next.timeTo);

    await this.db()('mkt_geo_offers')
      .withSchema(APP)
      .where({ id })
      .update(patch);

    return this.get(id);
  }

  async setActive(
    id: string,
    active: boolean,
    user: AuthenticatedUserContext,
  ): Promise<OfferRow> {
    const offer = await this.get(id);

    if (
      active &&
      offer.valid_to &&
      new Date(offer.valid_to).getTime() <= Date.now()
    ) {
      throw new UnprocessableEntityException({
        code: 'GEO_OFFER_EXPIRED',
        message: 'The offer has already ended. Change valid_to first.',
      });
    }

    await this.db()('mkt_geo_offers').withSchema(APP).where({ id }).update({
      is_active: active,
      updated_at: this.db().fn.now(),
      updated_by: user.claims.sub,
    });

    return this.get(id);
  }

  /* an offer that was never delivered can be deleted; otherwise deactivate it */
  async remove(id: string): Promise<{ deleted: true }> {
    await this.get(id);

    const used = await this.db()('mkt_geo_deliveries')
      .withSchema(APP)
      .where({ offer_id: id })
      .select<{ id: string }[]>('id')
      .first();
    const passes = await this.db()('mkt_geo_passes')
      .withSchema(APP)
      .where({ offer_id: id })
      .select<{ id: string }[]>('id')
      .first();

    if (used || passes) {
      throw new ConflictException({
        code: 'GEO_OFFER_IN_USE',
        message: 'The offer was already delivered. Deactivate it instead.',
      });
    }

    await this.db()('mkt_geo_pings')
      .withSchema(APP)
      .where({ offer_id: id })
      .update({ offer_id: null });
    await this.db()('mkt_geo_offers').withSchema(APP).where({ id }).delete();

    return { deleted: true };
  }

  toPublic(offer: OfferRow, locale: 'ar' | 'en'): PublicOffer {
    return {
      id: offer.id,
      code: offer.code,
      title: locale === 'ar' ? offer.title_ar : offer.title_en,
      body: locale === 'ar' ? offer.body_ar : offer.body_en,
      coupon_code: offer.coupon_code,
      link_url: offer.link_url,
      valid_to: offer.valid_to,
    };
  }

  /*
   * Active offers for a branch at a moment, best first. `distanceM` is null
   * when only listing (no radius check). Day / time are read in the restaurant
   * time zone.
   */
  async eligible(
    branchId: string,
    now: Date,
    timeZone: string,
    distanceM: number | null,
    defaultRadiusM: number,
  ): Promise<OfferRow[]> {
    const rows = await this.db()('mkt_geo_offers')
      .withSchema(APP)
      .where({ is_active: true })
      .where((w) => {
        void w.whereNull('branch_id').orWhere('branch_id', branchId);
      })
      .where((w) => {
        void w.whereNull('valid_from').orWhere('valid_from', '<=', now);
      })
      .where((w) => {
        void w.whereNull('valid_to').orWhere('valid_to', '>', now);
      })
      .select<OfferRow[]>('*')
      .orderBy([
        { column: 'priority' },
        { column: 'created_at', order: 'desc' },
      ]);
    const clock = localClock(now, timeZone);

    return rows.filter((o) => {
      if (
        o.days_of_week &&
        o.days_of_week.length > 0 &&
        !o.days_of_week.includes(clock.weekday)
      )
        return false;
      if (
        o.time_from &&
        o.time_to &&
        (clock.hhmm < o.time_from || clock.hhmm >= o.time_to)
      )
        return false;
      if (distanceM !== null && distanceM > (o.radius_m ?? defaultRadiusM))
        return false;

      return true;
    });
  }
}
