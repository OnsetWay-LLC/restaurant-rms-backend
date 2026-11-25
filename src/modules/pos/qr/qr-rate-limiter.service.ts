import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

/*
 * F1 — a small in-memory sliding-window limiter for the public endpoints
 * (single restaurant, single process, no Redis). Keys are built by the
 * caller, e.g. "session:<token>" or "ip:<address>:scan".
 */
@Injectable()
export class QrRateLimiter {
  private readonly hits = new Map<string, number[]>();

  /* throws 429 QR_RATE_LIMITED when `limit` hits happened in `windowMs` */
  check(key: string, limit: number, windowMs: number): void {
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);

    if (recent.length >= limit) {
      this.hits.set(key, recent);

      throw new HttpException(
        {
          code: 'QR_RATE_LIMITED',
          message: 'Too many requests. Please wait a moment and try again.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    recent.push(now);
    this.hits.set(key, recent);
  }

  /* drops idle keys; called by the job timer */
  sweep(maxAgeMs = 10 * 60 * 1000): void {
    const now = Date.now();

    for (const [key, times] of this.hits) {
      const last = times[times.length - 1];

      if (last === undefined || now - last > maxAgeMs) this.hits.delete(key);
    }
  }
}
