import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { Knex } from 'knex';

import { DatabaseService } from '../../database/database.service';
import { distanceMeters } from '../delivery/delivery.helpers';
import { QrIdentityService } from '../pos/qr/qr-identity.service';

import { DrcSettingsService } from './drc-settings.service';
import { APP } from './drc.constants';

export interface HourRow {
  weekday: number;
  is_closed: boolean;
  opens_at: string | null;
  closes_at: string | null;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const hm = (v: string | null): string | null => (v ? v.slice(0, 5) : null);

/* the weekday (0 = Sunday) and the minutes since midnight in a time zone */
export function localClock(
  timeZone: string,
  at = new Date(),
): { weekday: number; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '0';

  return {
    weekday: DAYS[get('weekday')] ?? 0,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

const toMin = (v: string): number => {
  const [h, m] = v.split(':');

  return Number(h) * 60 + Number(m);
};

/* open now + today's hours; overnight hours (closes <= opens) spill into the next day */
export function openStatus(
  hours: HourRow[],
  timeZone: string,
  at = new Date(),
) {
  if (hours.length === 0) {
    return {
      hours_configured: false,
      open_now: true,
      opens_at: null,
      closes_at: null,
    };
  }

  const { weekday, minutes } = localClock(timeZone, at);
  const today = hours.find((h) => h.weekday === weekday);
  const yesterday = hours.find((h) => h.weekday === (weekday + 6) % 7);
  const spill =
    yesterday &&
    !yesterday.is_closed &&
    yesterday.opens_at &&
    yesterday.closes_at &&
    toMin(yesterday.closes_at) <= toMin(yesterday.opens_at) &&
    minutes < toMin(yesterday.closes_at);
  let open = false;

  if (today && !today.is_closed && today.opens_at && today.closes_at) {
    const from = toMin(today.opens_at);
    const to = toMin(today.closes_at);

    open = to > from ? minutes >= from && minutes < to : minutes >= from;
  }

  return {
    hours_configured: true,
    open_now: open || Boolean(spill),
    opens_at: today && !today.is_closed ? today.opens_at : null,
    closes_at: today && !today.is_closed ? today.closes_at : null,
  };
}

/*
 * D19: the customer-app identity (restaurant name + published branding) and
 * the richer branch list (address, opening hours, open now). The old
 * GET /public/direct/branches is NOT changed; these are new endpoints.
 */
@Injectable()
export class DrcBranchInfoService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly settings: DrcSettingsService,
    private readonly identity: QrIdentityService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async restaurant() {
    const id = await this.identity.get();

    return { name: id.restaurant_name, branding: id.branding };
  }

  async hoursOf(branchId: string): Promise<HourRow[]> {
    const rows = await this.db()('drc_branch_hours')
      .withSchema(APP)
      .where({ branch_id: branchId })
      .orderBy('weekday', 'asc')
      .select<HourRow[]>('weekday', 'is_closed', 'opens_at', 'closes_at');

    return rows.map((r) => ({
      ...r,
      opens_at: hm(r.opens_at),
      closes_at: hm(r.closes_at),
    }));
  }

  /* the 7 days; a day that was never set is returned as is_closed=false with null times */
  async getHours(branchId: string) {
    await this.settings.branchById(branchId);

    const rows = await this.hoursOf(branchId);

    return {
      branch_id: branchId,
      configured: rows.length > 0,
      days: Array.from({ length: 7 }, (_, weekday) => {
        const r = rows.find((x) => x.weekday === weekday);

        return (
          r ?? { weekday, is_closed: false, opens_at: null, closes_at: null }
        );
      }),
    };
  }

  async setHours(
    branchId: string,
    days: {
      weekday: number;
      is_closed?: boolean;
      opens_at?: string | null;
      closes_at?: string | null;
    }[],
  ) {
    await this.settings.branchById(branchId);

    const seen = new Set<number>();

    for (const d of days) {
      if (seen.has(d.weekday)) {
        throw new UnprocessableEntityException({
          code: 'DRC_HOURS_DUPLICATE_DAY',
          message: `Weekday ${d.weekday} is sent twice.`,
        });
      }

      seen.add(d.weekday);

      if (!d.is_closed) {
        if (
          !d.opens_at ||
          !d.closes_at ||
          !HHMM.test(d.opens_at) ||
          !HHMM.test(d.closes_at)
        ) {
          throw new UnprocessableEntityException({
            code: 'DRC_HOURS_INVALID',
            message: `Weekday ${d.weekday}: send opens_at and closes_at as HH:MM or set is_closed.`,
          });
        }
      }
    }

    await this.db().transaction(async (trx) => {
      for (const d of days) {
        await trx('drc_branch_hours')
          .withSchema(APP)
          .insert({
            branch_id: branchId,
            weekday: d.weekday,
            is_closed: Boolean(d.is_closed),
            opens_at: d.is_closed ? null : d.opens_at,
            closes_at: d.is_closed ? null : d.closes_at,
          })
          .onConflict(['branch_id', 'weekday'])
          .merge();
      }
    });

    return this.getHours(branchId);
  }

  /* D19: every online branch with address, hours, open_now, prep time and (optionally) distance */
  async details(latitude?: number, longitude?: number) {
    const rows = await this.db()('branches as b')
      .withSchema(APP)
      .join('drc_branch_settings as s', 's.branch_id', 'b.id')
      .where({ 'b.status': 'active', 's.online_enabled': true })
      .select<
        {
          id: string;
          code: string;
          name: string;
          latitude: string | null;
          longitude: string | null;
          timezone_code: string;
          currency_code: string;
        }[]
      >(
        'b.id',
        'b.code',
        'b.name',
        'b.latitude',
        'b.longitude',
        'b.timezone_code',
        'b.currency_code',
      );
    const out: Record<string, unknown>[] = [];

    for (const b of rows) {
      const s = await this.settings.get(b.id);
      const status = openStatus(await this.hoursOf(b.id), b.timezone_code);
      const hasPoint = b.latitude !== null && b.longitude !== null;

      out.push({
        code: b.code,
        name: b.name,
        address: s.address,
        latitude: b.latitude,
        longitude: b.longitude,
        currency_code: b.currency_code,
        ...status,
        prep_minutes: s.min_prep_minutes,
        accepts: {
          delivery: s.accept_delivery,
          pickup: s.accept_pickup,
          dine_in: s.accept_dine_in,
          scheduled: s.accept_scheduled,
        },
        distance_m:
          latitude !== undefined && longitude !== undefined && hasPoint
            ? Math.round(
                distanceMeters(
                  [Number(b.longitude), Number(b.latitude)],
                  [longitude, latitude],
                ),
              )
            : null,
      });
    }

    if (latitude !== undefined) {
      out.sort(
        (a, c) =>
          ((a.distance_m as number | null) ?? Number.MAX_SAFE_INTEGER) -
          ((c.distance_m as number | null) ?? Number.MAX_SAFE_INTEGER),
      );
    }

    return out;
  }

  async nearestDetails(latitude: number, longitude: number) {
    const branches = await this.details(latitude, longitude);

    return { nearest: branches[0] ?? null, branches };
  }
}
