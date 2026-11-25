import type { Knex } from 'knex';

import {
  APP,
  BACKOFF_BASE_SECONDS,
  BACKOFF_MAX_SECONDS,
  DEFAULT_RETENTION_YEARS,
} from '../einvoicing.constants';

import { DEFAULT_RETRY_POLICY } from './ein-retry';
import type { RetryPolicy } from './ein-retry';

type Db = Knex | Knex.Transaction;

export interface PolicyRow {
  backoff_base_seconds: number;
  backoff_max_seconds: number;
  retention_years: number;
  retention_by_country: Record<string, number> | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export const DEFAULT_POLICY: PolicyRow = {
  backoff_base_seconds: BACKOFF_BASE_SECONDS,
  backoff_max_seconds: BACKOFF_MAX_SECONDS,
  retention_years: DEFAULT_RETENTION_YEARS,
  retention_by_country: {},
  updated_at: null,
  updated_by: null,
};

/* the single ein_policy row, else the SRS defaults (never throws on a missing row) */
export async function loadPolicy(db: Db): Promise<PolicyRow> {
  const row = await db('ein_policy')
    .withSchema(APP)
    .where({ id: 1 })
    .select<PolicyRow[]>(
      'backoff_base_seconds',
      'backoff_max_seconds',
      'retention_years',
      'retention_by_country',
      'updated_at',
      'updated_by',
    )
    .first();

  return row ?? DEFAULT_POLICY;
}

export async function loadRetryPolicy(db: Db): Promise<RetryPolicy> {
  try {
    const row = await loadPolicy(db);

    return {
      base_seconds: row.backoff_base_seconds,
      max_seconds: Math.max(row.backoff_base_seconds, row.backoff_max_seconds),
    };
  } catch {
    return DEFAULT_RETRY_POLICY;
  }
}

/* years a document of this country must be kept */
export function retentionYearsOf(
  policy: PolicyRow,
  countryCode: string,
): number {
  const own = policy.retention_by_country?.[countryCode];

  return typeof own === 'number' && own > 0 ? own : policy.retention_years;
}
