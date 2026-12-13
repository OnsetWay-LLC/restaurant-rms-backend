import {
  BadGatewayException,
  Controller,
  Get,
  Query,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';
import { isValidPoint } from '../geo.util';
import { MapProviderError } from '../providers/map-provider.service';

import { GeocodeService } from './geocode.service';

/* Not @MinLength on purpose: a short text must give GEOCODE_QUERY_INVALID. */
export class GeoGeocodeQueryDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @IsOptional()
  @IsString()
  @Length(2, 2)
  country?: string;

  /* accepted for the frontend's sake; the provider picks the language */
  @IsOptional()
  @IsString()
  @MaxLength(10)
  language?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10)
  limit?: number;
}

/*
 * D15: GET /geo/geocode, the frontend's name for the existing geocoder
 * (GET /map/geocode). Same permission as POST /delivery/zones/resolve.
 */
@Controller('geo')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class GeoGeocodeController {
  constructor(private readonly geocode: GeocodeService) {}

  @Get('geocode')
  @RequirePermission('delivery.zone.view', { scope: 'any' })
  async search(@Query() q: GeoGeocodeQueryDto) {
    const text = (q.q ?? '').trim();

    if (text.length < 2) {
      throw new UnprocessableEntityException({
        code: 'GEOCODE_QUERY_INVALID',
        message: 'The search text must be at least 2 characters.',
      });
    }

    const limit = q.limit ?? 5;
    let results;

    try {
      results = (await this.geocode.geocode(text, q.country, limit)).results;
    } catch (error) {
      if (error instanceof MapProviderError) {
        throw new BadGatewayException({
          code: 'GEOCODE_UNREACHABLE',
          message: 'The geocoding service is not reachable right now.',
        });
      }

      throw error;
    }

    const seen = new Set<string>();
    const items: { label: string; latitude: number; longitude: number }[] = [];

    for (const r of results) {
      if (!isValidPoint(r.lat, r.lng)) continue;

      const key = `${r.lat.toFixed(5)},${r.lng.toFixed(5)}`;

      if (seen.has(key)) continue;

      seen.add(key);
      items.push({ label: r.label, latitude: r.lat, longitude: r.lng });
      if (items.length >= limit) break;
    }

    return { items };
  }
}
