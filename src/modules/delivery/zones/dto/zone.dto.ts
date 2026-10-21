import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

import { ZONE_TYPES } from '../zones.types';
import type { ZoneType } from '../zones.types';

export class FeeTierDto {
  /* the order amount where the next tier starts; null = the last tier */
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  up_to!: number | null;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(10000000)
  fee!: number;
}

/*
 * FR-DLV-001 — POST /delivery/zones
 */
export class CreateZoneDto {
  @IsUUID()
  branch_id!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;

  @IsIn(ZONE_TYPES)
  zone_type!: ZoneType;

  /* polygon: GeoJSON { "type": "Polygon", "coordinates": [[[lng, lat], ...]] } */
  @IsOptional()
  @IsObject()
  boundary?: Record<string, unknown>;

  /* radius: metres from the branch location */
  @IsOptional()
  @IsInt()
  @Min(50)
  @Max(100000)
  radius_m?: number;

  /* named_area: the neighbourhood names */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  @MaxLength(150, { each: true })
  areas?: string[];

  @IsOptional()
  @IsIn(['fixed', 'tiered'])
  fee_mode?: 'fixed' | 'tiered';

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(10000000)
  base_fee?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => FeeTierDto)
  fee_tiers?: FeeTierDto[];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(10000000)
  min_order_amount?: number;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsInt()
  @Min(1)
  @Max(1440)
  eta_minutes?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  priority?: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class UpdateZoneDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsIn(ZONE_TYPES)
  zone_type?: ZoneType;

  @IsOptional()
  @IsObject()
  boundary?: Record<string, unknown>;

  @IsOptional()
  @IsInt()
  @Min(50)
  @Max(100000)
  radius_m?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  @MaxLength(150, { each: true })
  areas?: string[];

  @IsOptional()
  @IsIn(['fixed', 'tiered'])
  fee_mode?: 'fixed' | 'tiered';

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(10000000)
  base_fee?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => FeeTierDto)
  fee_tiers?: FeeTierDto[];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(10000000)
  min_order_amount?: number;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsInt()
  @Min(1)
  @Max(1440)
  eta_minutes?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  priority?: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class ListZonesQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  is_active?: 'true' | 'false';

  @IsOptional()
  @IsIn(['active', 'archived', 'all'])
  status?: 'active' | 'archived' | 'all';
}

/*
 * POST /delivery/zones/resolve — coordinates, or an area name.
 */
export class ResolveZoneDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  area?: string;

  /* the basket total, for a tiered fee and the minimum order */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  order_amount?: number;
}
