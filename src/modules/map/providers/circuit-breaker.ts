export type BreakerState = 'closed' | 'open' | 'half_open';

export interface BreakerSnapshot {
  state: BreakerState;
  consecutive_failures: number;
  opened_at: string | null;
  last_error: string | null;
  last_success_at: string | null;
}

/*
 * BR-MAP-04 — a small in-memory circuit breaker per provider. After
 * `threshold` consecutive failures it opens for `openMs`; then one trial call
 * is let through (half-open): success closes it, failure re-opens it.
 */
export class CircuitBreaker {
  private failures = 0;
  private openedAt: number | null = null;
  private trialInFlight = false;
  private lastError: string | null = null;
  private lastSuccessAt: number | null = null;

  constructor(
    private readonly threshold = 3,
    private readonly openMs = 30_000,
    private readonly now: () => number = () => Date.now(),
  ) {}

  state(): BreakerState {
    if (this.openedAt === null) return 'closed';

    return this.now() - this.openedAt >= this.openMs ? 'half_open' : 'open';
  }

  /* true when a call may go to the provider; reserves the half-open trial */
  allow(): boolean {
    const s = this.state();

    if (s === 'closed') return true;

    if (s === 'half_open' && !this.trialInFlight) {
      this.trialInFlight = true;

      return true;
    }

    return false;
  }

  success(): void {
    this.failures = 0;
    this.openedAt = null;
    this.trialInFlight = false;
    this.lastSuccessAt = this.now();
  }

  failure(message: string): void {
    this.failures += 1;
    this.lastError = message.slice(0, 300);
    this.trialInFlight = false;

    if (this.failures >= this.threshold || this.openedAt !== null) {
      this.openedAt = this.now();
    }
  }

  reset(): void {
    this.success();
    this.lastError = null;
  }

  snapshot(): BreakerSnapshot {
    return {
      state: this.state(),
      consecutive_failures: this.failures,
      opened_at:
        this.openedAt === null ? null : new Date(this.openedAt).toISOString(),
      last_error: this.lastError,
      last_success_at:
        this.lastSuccessAt === null
          ? null
          : new Date(this.lastSuccessAt).toISOString(),
    };
  }
}
