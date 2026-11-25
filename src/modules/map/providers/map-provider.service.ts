import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { APP, MAP_PROVIDERS, errorMessage } from '../map.constants';
import { MapSettingsService } from '../settings/map-settings.service';

import { CircuitBreaker } from './circuit-breaker';
import type { BreakerSnapshot } from './circuit-breaker';
import type { IMapProvider } from './map-provider';

export type MapOperation = 'geocode' | 'reverse' | 'matrix';

export interface ProviderCallResult<T> {
  value: T;
  provider: string;
  fallback_used: boolean;
}

/* thrown when no provider could answer: 'quota' -> 429, 'unavailable' -> 503 */
export class MapProviderError extends HttpException {
  constructor(
    readonly reason: 'quota' | 'unavailable',
    detail: string,
  ) {
    super(
      reason === 'quota'
        ? {
            code: 'MAP_QUOTA_EXCEEDED',
            message: 'The daily map provider quota is used up.',
          }
        : {
            code: 'MAP_PROVIDER_UNAVAILABLE',
            message: `No map provider is available. ${detail}`.trim(),
          },
      reason === 'quota'
        ? HttpStatus.TOO_MANY_REQUESTS
        : HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
}

export interface ProviderHealthRow {
  code: string;
  label: string;
  role: 'primary' | 'fallback' | 'idle';
  breaker: BreakerSnapshot;
  usage_today: {
    geocode_calls: number;
    routing_calls: number;
    failures: number;
  };
}

interface UsageRow {
  provider: string;
  op_group: string;
  calls: number;
  failures: number;
}

function groupOf(op: MapOperation): 'geocode' | 'routing' {
  return op === 'matrix' ? 'routing' : 'geocode';
}

/*
 * FR-MAP-001 / BR-MAP-04 / BR-MAP-09 — picks primary then fallback provider,
 * skipping providers whose circuit is open or whose daily quota is used up,
 * and counts every call in map_provider_usage.
 */
@Injectable()
export class MapProviderService {
  private readonly logger = new Logger(MapProviderService.name);
  private readonly byCode = new Map<string, IMapProvider>();
  private readonly breakers = new Map<string, CircuitBreaker>();

  constructor(
    @Inject(MAP_PROVIDERS) providers: IMapProvider[],
    private readonly settings: MapSettingsService,
    private readonly databaseService: DatabaseService,
  ) {
    for (const p of providers) {
      this.byCode.set(p.code, p);
      this.breakers.set(p.code, new CircuitBreaker());
    }
  }

  codes(): { code: string; label: string }[] {
    return [...this.byCode.values()].map((p) => ({
      code: p.code,
      label: p.label,
    }));
  }

  has(code: string): boolean {
    return this.byCode.has(code);
  }

  private db() {
    return this.databaseService.getConnection();
  }

  private async usageToday(): Promise<UsageRow[]> {
    const r: { rows: UsageRow[] } = await this.db().raw(
      `SELECT provider, op_group, calls, failures
         FROM ${APP}.map_provider_usage WHERE day = CURRENT_DATE`,
    );

    return r.rows;
  }

  private async record(
    provider: string,
    group: string,
    ok: boolean,
  ): Promise<void> {
    try {
      await this.db().raw(
        `INSERT INTO ${APP}.map_provider_usage (day, provider, op_group, calls, failures)
         VALUES (CURRENT_DATE, ?, ?, 1, ?)
         ON CONFLICT (day, provider, op_group) DO UPDATE
           SET calls = ${APP}.map_provider_usage.calls + 1,
               failures = ${APP}.map_provider_usage.failures + EXCLUDED.failures`,
        [provider, group, ok ? 0 : 1],
      );
    } catch (error) {
      this.logger.warn(`map usage counter failed: ${errorMessage(error)}`);
    }
  }

  /* the providers to try, in order: primary, then fallback */
  async chain(): Promise<string[]> {
    const s = await this.settings.get();
    const list = [s.primary_provider];

    if (s.fallback_provider && s.fallback_provider !== s.primary_provider) {
      list.push(s.fallback_provider);
    }

    return list;
  }

  async execute<T>(
    op: MapOperation,
    call: (provider: IMapProvider) => Promise<T>,
  ): Promise<ProviderCallResult<T>> {
    const s = await this.settings.get();
    const chain = await this.chain();
    const group = groupOf(op);
    const quota =
      group === 'geocode' ? s.geocode_daily_quota : s.routing_daily_quota;
    const usage = await this.usageToday();
    let quotaSkips = 0;
    let lastError = '';

    for (let i = 0; i < chain.length; i += 1) {
      const code = chain[i];
      const provider = this.byCode.get(code);
      const breaker = this.breakers.get(code);

      if (!provider || !breaker) {
        lastError = `provider ${code} is not installed`;
        continue;
      }

      const used = usage
        .filter((u) => u.provider === code && u.op_group === group)
        .reduce((sum, u) => sum + u.calls, 0);

      if (quota > 0 && used >= quota) {
        quotaSkips += 1;
        continue;
      }

      if (!breaker.allow()) {
        lastError = `${code}: circuit open`;
        continue;
      }

      try {
        const value = await call(provider);

        breaker.success();
        await this.record(code, group, true);

        return { value, provider: code, fallback_used: i > 0 };
      } catch (error) {
        lastError = `${code}: ${errorMessage(error)}`;
        breaker.failure(lastError);
        await this.record(code, group, false);
        this.logger.warn(`map provider failed (${op}): ${lastError}`);
      }
    }

    if (quotaSkips > 0 && quotaSkips === chain.length) {
      throw new MapProviderError('quota', '');
    }

    throw new MapProviderError('unavailable', lastError);
  }

  /* BR-MAP-13: true when the chain cannot serve a map request right now */
  async isMapLess(): Promise<{ map_less: boolean; reason: string | null }> {
    const s = await this.settings.get();
    const chain = await this.chain();
    const usage = await this.usageToday();
    const reasons: string[] = [];

    for (const code of chain) {
      const breaker = this.breakers.get(code);

      if (!this.byCode.has(code) || !breaker) {
        reasons.push(`${code}: not installed`);
      } else if (breaker.state() === 'open') {
        reasons.push(`${code}: circuit open`);
      } else {
        const used = usage
          .filter((u) => u.provider === code && u.op_group === 'geocode')
          .reduce((sum, u) => sum + u.calls, 0);

        if (s.geocode_daily_quota > 0 && used >= s.geocode_daily_quota) {
          reasons.push(`${code}: quota used up`);
        }
      }
    }

    const mapLess = reasons.length === chain.length;

    return { map_less: mapLess, reason: mapLess ? reasons.join('; ') : null };
  }

  async health(): Promise<ProviderHealthRow[]> {
    const chain = await this.chain();
    const usage = await this.usageToday();

    return [...this.byCode.values()].map((p) => {
      const mine = usage.filter((u) => u.provider === p.code);
      const breaker = this.breakers.get(p.code) as CircuitBreaker;

      return {
        code: p.code,
        label: p.label,
        role:
          chain[0] === p.code
            ? 'primary'
            : chain[1] === p.code
              ? 'fallback'
              : 'idle',
        breaker: breaker.snapshot(),
        usage_today: {
          geocode_calls: mine
            .filter((u) => u.op_group === 'geocode')
            .reduce((a, u) => a + u.calls, 0),
          routing_calls: mine
            .filter((u) => u.op_group === 'routing')
            .reduce((a, u) => a + u.calls, 0),
          failures: mine.reduce((a, u) => a + u.failures, 0),
        },
      };
    });
  }

  /* FR-MAP-001: test a provider before saving it as primary */
  async testConnection(code: string): Promise<{
    code: string;
    ok: boolean;
    latency_ms: number;
    error: string | null;
  }> {
    const provider = this.byCode.get(code);

    if (!provider) {
      return {
        code,
        ok: false,
        latency_ms: 0,
        error: 'provider is not installed',
      };
    }

    const started = Date.now();

    try {
      await provider.healthCheck();

      return { code, ok: true, latency_ms: Date.now() - started, error: null };
    } catch (error) {
      return {
        code,
        ok: false,
        latency_ms: Date.now() - started,
        error: errorMessage(error),
      };
    }
  }

  resetBreaker(code: string): boolean {
    const breaker = this.breakers.get(code);

    if (!breaker) return false;

    breaker.reset();

    return true;
  }
}
