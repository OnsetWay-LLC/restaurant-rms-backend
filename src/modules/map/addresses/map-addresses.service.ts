import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { DatabaseService } from '../../../database/database.service';
import { GeocodeService } from '../geocode/geocode.service';
import { isValidPoint } from '../geo.util';
import { APP } from '../map.constants';
import type { GeoPoint } from '../map.types';

interface AddressRow {
  id: string;
  customer_id: string;
  line1: string;
  line2: string | null;
  city: string | null;
  area: string | null;
  building: string | null;
  latitude: string | null;
  longitude: string | null;
}

export interface AddressGeoStatus {
  address_id: string;
  geocodable: boolean;
  lat: number | null;
  lng: number | null;
}

export interface AddressGeocodeResult extends AddressGeoStatus {
  source: 'cache' | 'provider' | 'cache_partial' | 'existing';
  label: string | null;
}

/*
 * FR-MAP-003 / BR-MAP-01 — customer addresses live in the CRM address book
 * (crm_customer_addresses, lat/lng optional so the map-less fallback works).
 * This service adds the delivery rule: an address without valid coordinates
 * cannot be used for a delivery order (MAP_ADDRESS_NOT_GEOCODABLE), and a
 * text-only address can be geocoded later (FR-MAP-017 reconcile).
 */
@Injectable()
export class MapAddressesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly geocode: GeocodeService,
  ) {}

  private db() {
    return this.databaseService.getConnection();
  }

  private async load(id: string): Promise<AddressRow> {
    const row = await this.db()('crm_customer_addresses')
      .withSchema(APP)
      .where({ id })
      .select<AddressRow[]>(
        'id',
        'customer_id',
        'line1',
        'line2',
        'city',
        'area',
        'building',
        'latitude',
        'longitude',
      )
      .first();

    if (!row) {
      throw new NotFoundException({
        code: 'CRM_ADDRESS_NOT_FOUND',
        message: 'Address was not found.',
      });
    }

    return row;
  }

  private pointOf(row: AddressRow): GeoPoint | null {
    if (row.latitude === null || row.longitude === null) return null;

    const lat = Number(row.latitude);
    const lng = Number(row.longitude);

    return isValidPoint(lat, lng) ? { lat, lng } : null;
  }

  /* for the delivery module: throws 422 MAP_ADDRESS_NOT_GEOCODABLE */
  async assertGeocodable(addressId: string): Promise<GeoPoint> {
    const row = await this.load(addressId);
    const point = this.pointOf(row);

    if (!point) {
      throw new UnprocessableEntityException({
        code: 'MAP_ADDRESS_NOT_GEOCODABLE',
        message:
          'This address has no valid coordinates; geocode it or pick the location on the map.',
      });
    }

    return point;
  }

  /* same rule for coordinates typed straight into a delivery order */
  assertCoordinates(
    lat: number | null | undefined,
    lng: number | null | undefined,
  ): GeoPoint {
    if (lat == null || lng == null || !isValidPoint(lat, lng)) {
      throw new UnprocessableEntityException({
        code: 'MAP_ADDRESS_NOT_GEOCODABLE',
        message: 'Valid coordinates are required for a delivery address.',
      });
    }

    return { lat, lng };
  }

  async check(addressId: string): Promise<AddressGeoStatus> {
    const point = this.pointOf(await this.load(addressId));

    return {
      address_id: addressId,
      geocodable: point !== null,
      lat: point?.lat ?? null,
      lng: point?.lng ?? null,
    };
  }

  /* geocodes the text of the address and stores lat/lng on it */
  async reconcile(
    addressId: string,
    force: boolean,
  ): Promise<AddressGeocodeResult> {
    const row = await this.load(addressId);
    const existing = this.pointOf(row);

    if (existing && !force) {
      return {
        address_id: addressId,
        geocodable: true,
        lat: existing.lat,
        lng: existing.lng,
        source: 'existing',
        label: null,
      };
    }

    const text = [row.line1, row.building, row.area, row.city]
      .filter((p): p is string => typeof p === 'string' && p.trim() !== '')
      .join(', ');
    const found = await this.geocode.geocode(text, undefined, 1);
    const best = found.results[0];

    if (!best) {
      throw new UnprocessableEntityException({
        code: 'MAP_ADDRESS_NOT_GEOCODABLE',
        message: 'The address text could not be located on the map.',
      });
    }

    await this.db()('crm_customer_addresses')
      .withSchema(APP)
      .where({ id: addressId })
      .update({
        latitude: best.lat,
        longitude: best.lng,
        updated_at: new Date(),
      });

    return {
      address_id: addressId,
      geocodable: true,
      lat: best.lat,
      lng: best.lng,
      source: found.source,
      label: best.label,
    };
  }
}
