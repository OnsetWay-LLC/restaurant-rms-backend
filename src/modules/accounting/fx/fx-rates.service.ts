import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Knex } from 'knex';

import { NotificationsService } from '../../notifications/notifications.service';
import { FiscalService } from '../fiscal/fiscal.service';

import {
  CreateExchangeRateDto,
  ListExchangeRatesQueryDto,
  ResolveRateQueryDto,
  UpdateFxSettingsDto,
} from './dto/fx.dto';
import { FxRepository } from './fx.repository';
import type {
  ExchangeRate,
  ExchangeRatePage,
  FetchResult,
  FxSettings,
  FxStatus,
  ResolvedRate,
} from './fx.types';

/*
 * Decision 18: a free API without a key that has JOD (the ECB feeds do
 * not). 1 base = rates[X] X.
 */
const PROVIDER = 'open.er-api.com';
const PROVIDER_URL = 'https://open.er-api.com/v6/latest/';
const FETCH_TIMEOUT_MS = 15000;

function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
      86400000,
  );
}

/*
 * FR-ORG-019 / BR-ORG-16 — daily exchange rates: the only source the
 * posting uses (decisions 17–19: free API + manual, fetched by a button
 * or every N hours; a missing rate falls back to the last known one,
 * flagged stale, up to max_stale_days).
 */
@Injectable()
export class FxRatesService {
  private readonly logger = new Logger(FxRatesService.name);
  private fetching = false;

  constructor(
    private readonly repository: FxRepository,
    private readonly fiscalService: FiscalService,
    private readonly notifications: NotificationsService,
  ) {}

  async list(query: ListExchangeRatesQueryDto): Promise<ExchangeRatePage> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const result = await this.repository.list({
      currency_code: query.currency_code,
      date_from: query.date_from?.slice(0, 10),
      date_to: query.date_to?.slice(0, 10),
      source: query.source,
      limit,
      offset: (page - 1) * limit,
    });

    return { ...result, page, limit };
  }

  /*
   * A manual rate for a day (replaces the API value of that day).
   */
  async create(
    dto: CreateExchangeRateDto,
    actorUserId: string,
  ): Promise<ExchangeRate> {
    const base = await this.repository.baseCurrency();
    const from = dto.from_currency_code;
    const to = dto.to_currency_code;
    const today = await this.fiscalService.today();
    const date = dto.rate_date?.slice(0, 10) ?? today;

    if (from === to || (from !== base && to !== base)) {
      throw new UnprocessableEntityException({
        code: 'FX_PAIR_NOT_BASE',
        message: `One side of the pair must be the restaurant currency (${base}).`,
        base_currency: base,
      });
    }

    if (date > today) {
      throw new UnprocessableEntityException({
        code: 'FX_RATE_FUTURE_DATE',
        message: 'A rate cannot be entered for a future date.',
      });
    }

    const rate = new Decimal(dto.rate).toFixed(8);

    const id = await this.repository.knex.transaction(async (trx) => {
      /* one rate per pair and day, in either direction */
      const same = await this.repository.findDay(trx, from, to, date);
      const inverse = await this.repository.findDay(trx, to, from, date);

      if (inverse) await this.repository.remove(trx, inverse.id);

      if (same) {
        await this.repository.update(trx, same.id, {
          rate,
          source: 'manual',
          fetched_at: null,
          updated_by: actorUserId,
        });

        return same.id;
      }

      return this.repository.insert(trx, {
        from_currency_code: from,
        to_currency_code: to,
        rate,
        rate_date: date,
        source: 'manual',
        created_by: actorUserId,
      });
    });

    return (await this.repository.find(
      this.repository.knex,
      id,
    )) as ExchangeRate;
  }

  async remove(id: string): Promise<{ deleted: true }> {
    const row = await this.repository.find(this.repository.knex, id);

    if (!row) {
      throw new NotFoundException({
        code: 'FX_RATE_NOT_FOUND',
        message: 'Exchange rate was not found.',
      });
    }

    if (await this.repository.isUsed(id)) {
      throw new ConflictException({
        code: 'FX_RATE_IN_USE',
        message: 'Journal entries were posted with this rate.',
      });
    }

    await this.repository.remove(this.repository.knex, id);

    return { deleted: true };
  }

  async resolveQuery(query: ResolveRateQueryDto): Promise<ResolvedRate> {
    const base = await this.repository.baseCurrency();
    const date = query.date?.slice(0, 10) ?? (await this.fiscalService.today());
    const resolved = await this.resolve(
      this.repository.knex,
      query.from,
      query.to ?? base,
      date,
    );

    if (!resolved) {
      throw new NotFoundException({
        code: 'NO_RATE_AVAILABLE',
        message: `No ${query.from}/${query.to ?? base} rate on or before ${date}.`,
      });
    }

    return resolved;
  }

  /*
   * The rate of the date, or the last one before it (is_stale).
   */
  async resolve(
    db: Knex | Knex.Transaction,
    from: string,
    to: string,
    date: string,
  ): Promise<ResolvedRate | null> {
    if (from === to) {
      return {
        from_currency_code: from,
        to_currency_code: to,
        rate: '1.00000000',
        rate_date: date,
        requested_date: date,
        source: 'identity',
        is_stale: false,
        stale_days: 0,
        exchange_rate_id: null,
        inverse: false,
      };
    }

    const row = await this.repository.latest(db, from, to, date);

    if (!row) return null;

    const inverse = row.from_currency_code !== from;
    const staleDays = daysBetween(row.rate_date, date);

    return {
      from_currency_code: from,
      to_currency_code: to,
      rate: inverse
        ? new Decimal(1)
            .div(row.rate)
            .toDecimalPlaces(8, Decimal.ROUND_HALF_UP)
            .toFixed(8)
        : new Decimal(row.rate).toFixed(8),
      rate_date: row.rate_date,
      requested_date: date,
      source: row.source,
      is_stale: staleDays > 0,
      stale_days: staleDays,
      exchange_rate_id: row.id,
      inverse,
    };
  }

  /*
   * acc_fx_rate_snapshot — called by the posting service inside the
   * posting transaction. The rate is kept with the entry for ever.
   */
  async snapshot(
    trx: Knex.Transaction,
    from: string,
    base: string,
    date: string,
  ): Promise<{ id: string; rate: string; is_stale: boolean }> {
    const resolved = await this.resolve(trx, from, base, date);

    if (!resolved) {
      throw new UnprocessableEntityException({
        code: 'ACC_FX_RATE_MISSING',
        message: `There is no ${from}/${base} exchange rate on or before ${date}.`,
        currency_code: from,
        date,
      });
    }

    const settings = await this.repository.settings(trx);

    if (resolved.stale_days > settings.fx_max_stale_days) {
      throw new UnprocessableEntityException({
        code: 'ACC_FX_RATE_STALE',
        message: `The last ${from}/${base} rate is from ${resolved.rate_date}; enter today's rate.`,
        currency_code: from,
        rate_date: resolved.rate_date,
        max_stale_days: settings.fx_max_stale_days,
      });
    }

    const id = await this.repository.insertSnapshot(trx, {
      exchange_rate_id: resolved.exchange_rate_id,
      from_currency_code: from,
      to_currency_code: base,
      rate: resolved.rate,
      rate_date: resolved.rate_date,
      requested_date: date,
      source: resolved.source === 'identity' ? 'manual' : resolved.source,
      is_stale: resolved.is_stale,
    });

    return { id, rate: resolved.rate, is_stale: resolved.is_stale };
  }

  /* ------------------------------ settings / status ----------------- */

  async settings(): Promise<FxSettings> {
    const row = await this.repository.settings();
    const base = await this.repository.baseCurrency();

    return {
      base_currency: base,
      foreign_currencies: (await this.repository.branchCurrencies())
        .filter((code) => code !== base)
        .sort(),
      auto_fetch: row.fx_auto_fetch,
      fetch_interval_hours: row.fx_fetch_interval_hours,
      max_stale_days: row.fx_max_stale_days,
      last_fetch_at: row.fx_last_fetch_at,
      last_fetch_status: row.fx_last_fetch_status,
      last_fetch_error: row.fx_last_fetch_error,
      provider: PROVIDER,
    };
  }

  async updateSettings(dto: UpdateFxSettingsDto): Promise<FxStatus> {
    const data: Record<string, unknown> = {};

    if (dto.auto_fetch !== undefined) data.fx_auto_fetch = dto.auto_fetch;
    if (dto.fetch_interval_hours !== undefined)
      data.fx_fetch_interval_hours = dto.fetch_interval_hours;
    if (dto.max_stale_days !== undefined)
      data.fx_max_stale_days = dto.max_stale_days;

    if (Object.keys(data).length > 0)
      await this.repository.updateSettings(data);

    return this.status();
  }

  async status(): Promise<FxStatus> {
    const settings = await this.settings();
    const today = await this.fiscalService.today();
    const currencies = [];

    for (const code of settings.foreign_currencies) {
      const resolved = await this.resolve(
        this.repository.knex,
        code,
        settings.base_currency,
        today,
      );

      currencies.push({
        currency_code: code,
        latest: resolved
          ? {
              rate_to_base: resolved.rate,
              rate_date: resolved.rate_date,
              source: resolved.source as 'manual' | 'api',
            }
          : null,
        stale_today: !resolved || resolved.is_stale,
        blocked: !resolved || resolved.stale_days > settings.max_stale_days,
      });
    }

    return {
      ...settings,
      today,
      currencies,
      stale_entries: await this.repository.staleEntries(),
    };
  }

  /* ------------------------------ API fetch ------------------------- */

  /*
   * Decision 19: by the button (POST .../fetch) or every N hours. Saves
   * today's rate of every branch currency; a manual rate of the day is
   * never overwritten.
   */
  async fetchRates(actorUserId: string | null): Promise<FetchResult> {
    if (this.fetching) {
      throw new ConflictException({
        code: 'FX_FETCH_RUNNING',
        message: 'Rates are being fetched right now.',
      });
    }

    this.fetching = true;

    try {
      const base = await this.repository.baseCurrency();
      const foreign = (await this.repository.branchCurrencies()).filter(
        (code) => code !== base,
      );
      const today = await this.fiscalService.today();
      let rates: Record<string, number> = {};

      try {
        /* no branch in another currency: nothing to fetch */
        if (foreign.length > 0) rates = await this.download(base);
      } catch (error) {
        const message = (error as Error).message.slice(0, 500);
        const before = await this.repository.settings();

        await this.repository.updateSettings({
          fx_last_fetch_at: this.repository.knex.fn.now(),
          fx_last_fetch_status: 'failed',
          fx_last_fetch_error: message,
        });

        if (before.fx_last_fetch_status !== 'failed') {
          await this.notifications.notifySafe({
            type: 'accounting.fx_fetch_failed',
            params: { provider: PROVIDER, error: message },
            entity: { kind: 'fx_rates', id: 'fetch', label: PROVIDER },
            branchId: null,
            recipients: {
              permissions: [{ code: 'org.fx_rate.manage', branchId: null }],
            },
          });
        }

        throw new UnprocessableEntityException({
          code: 'FX_FETCH_FAILED',
          message: `Could not fetch rates from ${PROVIDER}: ${message}`,
        });
      }

      const result: FetchResult = {
        fetched_at: new Date(),
        rate_date: today,
        saved: [],
        kept_manual: [],
        missing: [],
      };

      await this.repository.knex.transaction(async (trx) => {
        for (const code of foreign) {
          const value = rates[code];

          if (typeof value !== 'number' || !(value > 0)) {
            result.missing.push(code);
            continue;
          }

          const rate = new Decimal(value).toDecimalPlaces(8).toFixed(8);
          const same = await this.repository.findDay(trx, base, code, today);
          const inverse = await this.repository.findDay(trx, code, base, today);

          if (same?.source === 'manual' || inverse?.source === 'manual') {
            result.kept_manual.push(code);
            continue;
          }

          if (inverse) await this.repository.remove(trx, inverse.id);

          if (same) {
            await this.repository.update(trx, same.id, {
              rate,
              fetched_at: trx.fn.now(),
              updated_by: actorUserId,
            });
          } else {
            await this.repository.insert(trx, {
              from_currency_code: base,
              to_currency_code: code,
              rate,
              rate_date: today,
              source: 'api',
              fetched_at: trx.fn.now(),
              created_by: actorUserId,
            });
          }

          result.saved.push({ currency_code: code, rate });
        }
      });

      await this.repository.updateSettings({
        fx_last_fetch_at: this.repository.knex.fn.now(),
        fx_last_fetch_status: 'ok',
        fx_last_fetch_date: today,
        fx_last_fetch_error: result.missing.length
          ? `No rate for ${result.missing.join(', ')}`
          : null,
      });

      await this.notifications.resolve(this.notifications.knex, {
        kind: 'fx_rates',
        id: 'fetch',
      });

      return result;
    } finally {
      this.fetching = false;
    }
  }

  private async download(base: string): Promise<Record<string, number>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const response = await fetch(`${PROVIDER_URL}${base}`, {
        signal: controller.signal,
      });

      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const body = (await response.json()) as {
        result?: string;
        rates?: Record<string, number>;
        'error-type'?: string;
      };

      if (body.result !== 'success' || !body.rates) {
        throw new Error(body['error-type'] ?? 'unexpected response');
      }

      return body.rates;
    } catch (error) {
      this.logger.warn(`FX fetch failed: ${String(error)}`);

      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      clearTimeout(timer);
    }
  }
}
