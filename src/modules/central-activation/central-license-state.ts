import type { LicensePayload } from './central-license.types';

export type LicenseState =
  | 'active'
  | 'grace'
  | 'expired_read_only'
  | 'offline_read_only'
  | 'suspended_read_only';

export interface LicenseEvaluation {
  state: LicenseState;
  /* The state itself means read-only (before observe/enforce is applied). */
  restricted: boolean;
  /* Writes are really blocked: restricted AND the license is enforcing. */
  read_only: boolean;
  /* Show a banner (grace, or restricted but only observed). */
  banner: boolean;
  enforcement_mode: 'enforce' | 'observe';
  expires_at: string;
  grace_ends_at: string;
  /* When the offline grace runs out if no refresh succeeds. */
  offline_deadline: string | null;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/*
 * Product-side evaluation order (license.schema.json, "$comment"):
 *   2) suspended / cancelled            -> suspended_read_only
 *   3) now > last_refresh_ok + offline  -> offline_read_only
 *   4) now > expires_at + grace_days    -> expired_read_only
 *      between expires_at and that      -> grace (full access + banner)
 *   5) otherwise                        -> active
 * Any *_read_only result is only a banner while enforcement.mode = observe
 * and now < enforce_from (or there is no enforce_from).
 * Step 1 (no license stored) is handled by the caller.
 */
export function evaluateLicense(
  payload: LicensePayload,
  lastRefreshOkAt: Date | null,
  now: Date,
): LicenseEvaluation {
  const expiresMs = Date.parse(payload.subscription.expires_at);
  const graceEndsMs = expiresMs + payload.expiry_policy.grace_days * DAY_MS;

  const offlineDeadlineMs = lastRefreshOkAt
    ? lastRefreshOkAt.getTime() +
      payload.connectivity.offline_grace_hours * HOUR_MS
    : null;

  const nowMs = now.getTime();

  let state: LicenseState;

  if (payload.status === 'suspended' || payload.status === 'cancelled') {
    state = 'suspended_read_only';
  } else if (offlineDeadlineMs !== null && nowMs > offlineDeadlineMs) {
    state = 'offline_read_only';
  } else if (nowMs > graceEndsMs) {
    state = 'expired_read_only';
  } else if (nowMs > expiresMs) {
    state = 'grace';
  } else {
    state = 'active';
  }

  const restricted = state.endsWith('_read_only');

  const enforceFromMs = payload.enforcement.enforce_from
    ? Date.parse(payload.enforcement.enforce_from)
    : null;

  const enforcing =
    payload.enforcement.mode === 'enforce' ||
    (enforceFromMs !== null && nowMs >= enforceFromMs);

  return {
    state,
    restricted,
    read_only: restricted && enforcing,
    banner: state !== 'active',
    enforcement_mode: enforcing ? 'enforce' : 'observe',
    expires_at: payload.subscription.expires_at,
    grace_ends_at: new Date(graceEndsMs).toISOString(),
    offline_deadline:
      offlineDeadlineMs === null
        ? null
        : new Date(offlineDeadlineMs).toISOString(),
  };
}
