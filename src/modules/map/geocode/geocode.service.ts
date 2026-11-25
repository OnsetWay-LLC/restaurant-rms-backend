import { Injectable, UnprocessableEntityException } from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { isValidPoint } from '../geo.util';
import { APP } from '../map.constants';
import type { GeocodeResult } from '../map.types';
import {
  MapProviderError,
  MapProviderService,
} from '../providers/map-provider.service';
import { MapSettingsService } from '../settings/map-settings.service';

export interface GeocodeResponse {
  query: string;
  results: GeocodeResult[];
  /* cache = served from map_geocode_cache, provider = a fresh call */
  source: 'cache' | 'provider' | 'cache_partial';
  provider: string | null;
  /* BR-MAP-09: the quota/outage left only cached answers */
  limited: boolean;
}

export interface ReverseGeocodeResponse {
  result: GeocodeResult | null;
  source: 'cache' | 'provider';
  provider: string | null;
}

interface CacheRow {
  id: string;
  result: GeocodeResult[];
  provider: string;
}

function normalize(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

/*
 * FR-MAP-004/005/006 — forward and reverse geocoding with a 30-day cache
 * (BR-MAP-02; the days come from map_settings.geocode_cache_days) and the
 * daily quota handled by MapProviderService.
 */
@Injectable()
export class GeocodeService {
  constructor(
    private readonly providers: MapProviderService,
    private readonly settings: MapSettingsService,
    private readonly databaseService: DatabaseService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private async readCache(
    kind: 'forward' | 'reverse',
    key: string,
  ): Promise<CacheRow | undefined> {
    const row = await this.db()('map_geocode_cache')
      .withSchema(APP)
      .where({ kind, cache_key: key })
      .where('expires_at', '>', new Date())
      .select<CacheRow[]>('id', 'result', 'provider')
      .first();

    if (row) {
      await this.db()('map_geocode_cache')
        .withSchema(APP)
        .where({ id: row.id })
        .increment('hit_count', 1);
    }

    return row;
  }

  private async writeCache(
    kind: 'forward' | 'reverse',
    key: string,
    queryText: string,
    country: string | null,
    results: GeocodeResult[],
    provider: string,
  ): Promise<void> {
    const s = await this.settings.get();
    const expires = new Date(
      Date.now() + s.geocode_cache_days * 24 * 60 * 60 * 1000,
    );

    await this.db()('map_geocode_cache')
      .withSchema(APP)
      .insert({
        kind,
        cache_key: key,
        query_text: queryText.slice(0, 400),
        country,
        result: JSON.stringify(results),
        provider,
        hit_count: 0,
        expires_at: expires,
      })
      .onConflict(['kind', 'cache_key'])
      .merge({
        result: JSON.stringify(results),
        provider,
        query_text: queryText.slice(0, 400),
        expires_at: expires,
        created_at: new Date(),
      });
  }

  async geocode(
    query: string,
    country: string | undefined,
    limit: number,
  ): Promise<GeocodeResponse> {
    const s = await this.settings.get();
    const norm = normalize(query);
    const cc = (country ?? s.country_default).toUpperCase();
    const key = `${cc}|${norm}`;
    const cached = await this.readCache('forward', key);

    if (cached) {
      return {
        query,
        results: cached.result.slice(0, limit),
        source: 'cache',
        provider: cached.provider,
        limited: false,
      };
    }

    try {
      const call = await this.providers.execute('geocode', (p) =>
        p.geocode(query, { country: cc, limit: Math.max(limit, 5) }),
      );

      if (call.value.length > 0) {
        await this.writeCache(
          'forward',
          key,
          norm,
          cc,
          call.value,
          call.provider,
        );
      }

      return {
        query,
        results: call.value.slice(0, limit),
        source: 'provider',
        provider: call.provider,
        limited: false,
      };
    } catch (error) {
      if (!(error instanceof MapProviderError)) throw error;

      /* BR-MAP-09: cache-only mode */
      const partial = await this.db()('map_geocode_cache')
        .withSchema(APP)
        .where({ kind: 'forward', country: cc })
        .where('expires_at', '>', new Date())
        .whereRaw('query_text LIKE ?', [`%${norm.replace(/[%_]/g, '')}%`])
        .orderBy('hit_count', 'desc')
        .limit(3)
        .select<CacheRow[]>('id', 'result', 'provider');
      const merged = partial.flatMap((r) => r.result).slice(0, limit);

      if (merged.length === 0) throw error;

      return {
        query,
        results: merged,
        source: 'cache_partial',
        provider: null,
        limited: true,
      };
    }
  }

  async reverse(lat: number, lng: number): Promise<ReverseGeocodeResponse> {
    if (!isValidPoint(lat, lng)) {
      throw new UnprocessableEntityException({
        code: 'MAP_INVALID_COORDINATES',
        message: 'Latitude/longitude are out of range.',
      });
    }

    const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
    const cached = await this.readCache('reverse', key);

    if (cached) {
      return {
        result: cached.result[0] ?? null,
        source: 'cache',
        provider: cached.provider,
      };
    }

    const call = await this.providers.execute('reverse', (p) =>
      p.reverseGeocode({ lat, lng }),
    );

    if (call.value) {
      await this.writeCache(
        'reverse',
        key,
        key,
        null,
        [call.value],
        call.provider,
      );
    }

    return { result: call.value, source: 'provider', provider: call.provider };
  }

  /* daily housekeeping: drops expired entries */
  async purgeExpired(): Promise<number> {
    return this.db()('map_geocode_cache')
      .withSchema(APP)
      .where('expires_at', '<', new Date())
      .del();
  }
}
