import type { TravelMode } from '../map.constants';
import type { GeocodeResult, GeoPoint, MatrixCell } from '../map.types';

/*
 * FR-MAP-001 — the one contract every map vendor (Google, Mapbox, HERE,
 * Nominatim + OSRM ...) is wrapped in. Consumers never know which vendor
 * answered. Real adapters are added later by providing one more IMapProvider
 * under the MAP_PROVIDERS token; the built-in "mock" works with no network.
 */
export interface IMapProvider {
  /* stable code stored in map_settings.primary_provider / fallback_provider */
  readonly code: string;
  readonly label: string;

  geocode(
    query: string,
    options: { country?: string; limit: number },
  ): Promise<GeocodeResult[]>;

  reverseGeocode(point: GeoPoint): Promise<GeocodeResult | null>;

  distanceMatrix(
    origins: GeoPoint[],
    destinations: GeoPoint[],
    mode: TravelMode,
  ): Promise<MatrixCell[][]>;

  /* throws when the vendor is not reachable */
  healthCheck(): Promise<void>;
}
