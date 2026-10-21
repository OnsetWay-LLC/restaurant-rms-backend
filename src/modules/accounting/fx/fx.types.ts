export type FxSource = 'manual' | 'api';

export interface ExchangeRate {
  id: string;
  from_currency_code: string;
  to_currency_code: string;
  rate: string;
  rate_date: string;
  source: FxSource;
  fetched_at: Date | null;
  created_by: string | null;
  created_at: Date;
  updated_by: string | null;
  updated_at: Date | null;
}

export interface ExchangeRatePage {
  items: ExchangeRate[];
  total: number;
  page: number;
  limit: number;
}

/*
 * FR-ORG-019 resolve: the rate of the date, or the last one before it
 * (is_stale). `rate` is always "1 from = rate to" (an inverse row is
 * turned around).
 */
export interface ResolvedRate {
  from_currency_code: string;
  to_currency_code: string;
  rate: string;
  rate_date: string;
  requested_date: string;
  source: FxSource | 'identity';
  is_stale: boolean;
  stale_days: number;
  exchange_rate_id: string | null;
  inverse: boolean;
}

export interface FxSnapshot {
  id: string;
  from_currency_code: string;
  to_currency_code: string;
  rate: string;
  rate_date: string;
  requested_date: string;
  is_stale: boolean;
}

export interface FxSettings {
  base_currency: string;
  /* the branch currencies other than the base */
  foreign_currencies: string[];
  auto_fetch: boolean;
  fetch_interval_hours: number;
  max_stale_days: number;
  last_fetch_at: Date | null;
  last_fetch_status: 'ok' | 'failed' | null;
  last_fetch_error: string | null;
  provider: string;
}

export interface FxCurrencyStatus {
  currency_code: string;
  latest: {
    rate_to_base: string;
    rate_date: string;
    source: FxSource;
  } | null;
  /* no rate for today */
  stale_today: boolean;
  /* posting in this currency would stop (older than max_stale_days) */
  blocked: boolean;
}

export interface FxStatus extends FxSettings {
  today: string;
  currencies: FxCurrencyStatus[];
  /* posted entries that used an old rate */
  stale_entries: number;
}

export interface FetchResult {
  fetched_at: Date;
  rate_date: string;
  saved: { currency_code: string; rate: string }[];
  /* a manual rate exists for the day: the API value is not saved */
  kept_manual: string[];
  missing: string[];
}
