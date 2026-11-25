import {
  BACKOFF_BASE_SECONDS,
  BACKOFF_MAX_SECONDS,
  DEFAULT_MAX_ATTEMPTS,
} from '../einvoicing.constants';

export interface RetryPolicy {
  base_seconds: number;
  max_seconds: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  base_seconds: BACKOFF_BASE_SECONDS,
  max_seconds: BACKOFF_MAX_SECONDS,
};

/*
 * Seconds to wait after the n-th failed automatic attempt (n >= 1):
 * base, 2 x base, 4 x base ... capped at max (SRS BR-EIV-05: 30 s .. 30 min).
 * The policy comes from ein_policy (see ein-policy.ts); the default is the SRS.
 */
export function backoffSeconds(
  attempt: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
): number {
  const n = Math.min(60, Math.max(1, Math.floor(attempt)));
  const seconds = policy.base_seconds * 2 ** (n - 1);

  return Math.min(seconds, policy.max_seconds);
}

/* config.max_attempts, between 1 and 50, default 8 */
export function maxAttemptsOf(config: Record<string, unknown>): number {
  const raw = Number(config.max_attempts);

  if (!Number.isFinite(raw)) return DEFAULT_MAX_ATTEMPTS;

  return Math.min(50, Math.max(1, Math.floor(raw)));
}
