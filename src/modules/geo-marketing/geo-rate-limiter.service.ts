import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

/*
 * A small in-memory sliding-window limiter for the public geo endpoints
 * (single restaurant, single process). Same idea as the QR limiter, with its
 * own error code.
 */
@Injectable()
export class GeoRateLimiter {
  private readonly hits = new Map<string, number[]>();

  check(key: string, limit: number, windowMs: number): void {
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);

    if (recent.length >= limit) {
      this.hits.set(key, recent);

      throw new HttpException(
        {
          code: 'GEO_RATE_LIMITED',
          message: 'Too many requests. Please wait a moment and try again.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    recent.push(now);
    this.hits.set(key, recent);
  }

  sweep(maxAgeMs = 10 * 60 * 1000): void {
    const now = Date.now();

    for (const [key, times] of this.hits) {
      const last = times[times.length - 1];

      if (last === undefined || now - last > maxAgeMs) this.hits.delete(key);
    }
  }
}
