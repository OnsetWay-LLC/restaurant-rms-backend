import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { Knex } from 'knex';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { DatabaseService } from '../../../database/database.service';
import { RestaurantService } from '../../organization/restaurant/restaurant.service';
import type { SettingsRow } from '../common/mkt-types';
import { nextWindowOpen, toMinutes } from '../common/mkt-util';
import type { UpdateMktSettingsDto } from '../dto/marketing.dto';
import { APP } from '../marketing.constants';
import type { MessageChannel } from '../marketing.constants';

/*
 * FR-MKT-011 / BR-MKT-06 — quiet hours (allowed sending window in the
 * restaurant's time zone, plus blocked days), the frequency cap and the
 * per-channel message costs. One row, like crm_settings.
 */
@Injectable()
export class MktSettingsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly restaurant: RestaurantService,
  ) {}

  private db(): Knex {
    return this.databaseService.getConnection();
  }

  async get(): Promise<SettingsRow> {
    const row = await this.db()('mkt_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .select<SettingsRow[]>(
        'id',
        'window_start',
        'window_end',
        this.db().raw(
          `ARRAY(SELECT to_char(d, 'YYYY-MM-DD') FROM unnest(blocked_dates) d ORDER BY d) AS blocked_dates`,
        ),
        'freq_cap_count',
        'freq_cap_hours',
        'default_throttle_per_minute',
        'attribution_window_days',
        'consent_validity_months',
        'channel_costs',
        'unsubscribe_url_template',
        'click_url_template',
        'token_ttl_days',
        'updated_at',
        'updated_by',
      )
      .first();

    if (!row) throw new Error('mkt_settings row is missing');

    return row;
  }

  async update(
    dto: UpdateMktSettingsDto,
    user: AuthenticatedUserContext,
  ): Promise<SettingsRow> {
    const current = await this.get();
    const start = dto.window_start ?? current.window_start;
    const end = dto.window_end ?? current.window_end;

    if (toMinutes(start) >= toMinutes(end)) {
      throw new UnprocessableEntityException({
        code: 'MKT_WINDOW_INVALID',
        message: 'The send window must start before it ends (same day).',
      });
    }

    const patch: Record<string, unknown> = {
      updated_at: this.db().fn.now(),
      updated_by: user.claims.sub,
    };

    if (dto.window_start !== undefined) patch.window_start = dto.window_start;
    if (dto.window_end !== undefined) patch.window_end = dto.window_end;
    if (dto.blocked_dates !== undefined) {
      const literal = `{${[...new Set(dto.blocked_dates)].join(',')}}`;
      patch.blocked_dates = this.db().raw('?::date[]', [literal]);
    }
    if (dto.freq_cap_count !== undefined)
      patch.freq_cap_count = dto.freq_cap_count;
    if (dto.freq_cap_hours !== undefined)
      patch.freq_cap_hours = dto.freq_cap_hours;
    if (dto.default_throttle_per_minute !== undefined) {
      patch.default_throttle_per_minute = dto.default_throttle_per_minute;
    }
    if (dto.attribution_window_days !== undefined) {
      patch.attribution_window_days = dto.attribution_window_days;
    }
    if (dto.consent_validity_months !== undefined) {
      patch.consent_validity_months = dto.consent_validity_months;
    }
    if (dto.channel_costs !== undefined) {
      patch.channel_costs = JSON.stringify({
        ...current.channel_costs,
        ...dto.channel_costs,
      });
    }
    if (dto.unsubscribe_url_template !== undefined) {
      patch.unsubscribe_url_template = dto.unsubscribe_url_template;
    }
    if (dto.click_url_template !== undefined) {
      patch.click_url_template = dto.click_url_template;
    }
    if (dto.token_ttl_days !== undefined)
      patch.token_ttl_days = dto.token_ttl_days;

    await this.db()('mkt_settings')
      .withSchema(APP)
      .where({ id: 1 })
      .update(patch);

    return this.get();
  }

  /* cost of one message part on a channel, 4 decimals as text */
  unitCost(settings: SettingsRow, channel: MessageChannel): string {
    return settings.channel_costs[channel] ?? '0.0000';
  }

  /* null = may send now; otherwise the instant the window next opens */
  async nextOpen(now: Date, settings?: SettingsRow): Promise<Date | null> {
    const s = settings ?? (await this.get());
    const tz = (await this.restaurant.getProfile()).timezone;

    return nextWindowOpen(
      now,
      tz,
      s.window_start,
      s.window_end,
      s.blocked_dates,
    );
  }

  async windows(): Promise<{
    timezone: string;
    window_start: string;
    window_end: string;
    blocked_dates: string[];
    open_now: boolean;
    next_open_at: Date | null;
  }> {
    const s = await this.get();
    const tz = (await this.restaurant.getProfile()).timezone;
    const next = nextWindowOpen(
      new Date(),
      tz,
      s.window_start,
      s.window_end,
      s.blocked_dates,
    );

    return {
      timezone: tz,
      window_start: s.window_start,
      window_end: s.window_end,
      blocked_dates: s.blocked_dates,
      open_now: next === null,
      next_open_at: next,
    };
  }
}
