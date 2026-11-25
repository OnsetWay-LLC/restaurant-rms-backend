import { Injectable } from '@nestjs/common';

import { estimateMatrix, haversineM, isValidPoint } from '../geo.util';
import type { TravelMode } from '../map.constants';
import type { GeocodeResult, GeoPoint, MatrixCell } from '../map.types';

import type { IMapProvider } from './map-provider';

interface Place {
  names: string[];
  area: string;
  city: string;
  lat: number;
  lng: number;
}

/* a tiny built-in gazetteer of Amman districts so the flow works offline */
const GAZETTEER: Place[] = [
  {
    names: ['downtown', 'وسط البلد', 'البلد'],
    area: 'Downtown',
    city: 'Amman',
    lat: 31.9515,
    lng: 35.9239,
  },
  {
    names: ['abdoun', 'عبدون'],
    area: 'Abdoun',
    city: 'Amman',
    lat: 31.9406,
    lng: 35.8873,
  },
  {
    names: ['sweifieh', 'الصويفية'],
    area: 'Sweifieh',
    city: 'Amman',
    lat: 31.9569,
    lng: 35.8668,
  },
  {
    names: ['seventh circle', '7th circle', 'الدوار السابع'],
    area: 'Seventh Circle',
    city: 'Amman',
    lat: 31.9603,
    lng: 35.8631,
  },
  {
    names: ['jabal amman', 'جبل عمان'],
    area: 'Jabal Amman',
    city: 'Amman',
    lat: 31.9501,
    lng: 35.9148,
  },
  {
    names: ['shmeisani', 'الشميساني'],
    area: 'Shmeisani',
    city: 'Amman',
    lat: 31.9663,
    lng: 35.9099,
  },
  {
    names: ['khalda', 'خلدا'],
    area: 'Khalda',
    city: 'Amman',
    lat: 31.9923,
    lng: 35.8351,
  },
  {
    names: ['tla al ali', 'تلاع العلي'],
    area: 'Tla Al Ali',
    city: 'Amman',
    lat: 31.9892,
    lng: 35.8806,
  },
  {
    names: ['jubeiha', 'الجبيهة'],
    area: 'Jubeiha',
    city: 'Amman',
    lat: 32.0222,
    lng: 35.8731,
  },
  {
    names: ['marka', 'ماركا'],
    area: 'Marka',
    city: 'Amman',
    lat: 31.9796,
    lng: 35.9922,
  },
  {
    names: ['wadi saqra', 'وادي صقرة'],
    area: 'Wadi Saqra',
    city: 'Amman',
    lat: 31.9608,
    lng: 35.9014,
  },
  {
    names: ['dabouq', 'دابوق'],
    area: 'Dabouq',
    city: 'Amman',
    lat: 32.0008,
    lng: 35.8419,
  },
];

const NEAREST_LIMIT_M = 5000;
const COORDS = /^\s*(-?\d{1,3}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;

function toResult(place: Place, confidence: number): GeocodeResult {
  return {
    label: `${place.area}, ${place.city}`,
    lat: place.lat,
    lng: place.lng,
    city: place.city,
    area: place.area,
    country: 'JO',
    confidence,
  };
}

/*
 * Built-in provider: no network, deterministic. Accepts "lat,lng" text, then
 * matches district names; distances are straight line x 1.3 at an average
 * speed (see geo.util). Replace/extend by registering a real adapter.
 */
@Injectable()
export class MockMapProvider implements IMapProvider {
  readonly code = 'mock';
  readonly label = 'Built-in offline provider (haversine)';

  geocode(
    query: string,
    options: { country?: string; limit: number },
  ): Promise<GeocodeResult[]> {
    const text = query.trim().toLowerCase();
    const coords = COORDS.exec(text);

    if (coords) {
      const lat = Number(coords[1]);
      const lng = Number(coords[2]);

      if (isValidPoint(lat, lng)) {
        return Promise.resolve([
          {
            label: `${lat}, ${lng}`,
            lat,
            lng,
            city: null,
            area: null,
            country: options.country ?? null,
            confidence: 1,
          },
        ]);
      }
    }

    const hits = GAZETTEER.filter((p) =>
      p.names.some((n) => text.includes(n.toLowerCase())),
    );

    return Promise.resolve(
      hits.slice(0, options.limit).map((p) => toResult(p, 0.8)),
    );
  }

  reverseGeocode(point: GeoPoint): Promise<GeocodeResult | null> {
    let best: Place | null = null;
    let bestD = Number.POSITIVE_INFINITY;

    for (const p of GAZETTEER) {
      const d = haversineM(point, p);

      if (d < bestD) {
        bestD = d;
        best = p;
      }
    }

    if (best && bestD <= NEAREST_LIMIT_M) {
      return Promise.resolve({
        ...toResult(best, 0.5),
        lat: point.lat,
        lng: point.lng,
      });
    }

    return Promise.resolve({
      label: `${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}`,
      lat: point.lat,
      lng: point.lng,
      city: null,
      area: null,
      country: null,
      confidence: 0.1,
    });
  }

  distanceMatrix(
    origins: GeoPoint[],
    destinations: GeoPoint[],
    mode: TravelMode,
  ): Promise<MatrixCell[][]> {
    return Promise.resolve(estimateMatrix(origins, destinations, mode));
  }

  healthCheck(): Promise<void> {
    return Promise.resolve();
  }
}
