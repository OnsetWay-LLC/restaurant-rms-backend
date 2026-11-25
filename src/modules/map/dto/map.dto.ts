import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { POD_KINDS, POD_POLICIES, TRAVEL_MODES } from '../map.constants';
import type { PodKind, PodPolicy, TravelMode } from '../map.constants';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/* ------------------------------ shared ------------------------------ */

export class PointDto {
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;
}

/* ------------------------------ provider config ------------------------------ */

export class UpdateProviderConfigDto {
  @IsOptional()
  @IsString()
  @MaxLength(40)
  primary_provider?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  fallback_provider?: string | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  geocode_daily_quota?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  routing_daily_quota?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  geocode_cache_days?: number;

  @IsOptional()
  @IsString()
  @Length(2, 2)
  country_default?: string;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(3)
  detour_factor?: number;

  @IsOptional()
  @IsNumber()
  @Min(5)
  @Max(120)
  avg_speed_kmh?: number;
}

export class TestConnectionDto {
  @IsString()
  @MaxLength(40)
  provider!: string;
}

export class UpdateRetentionPolicyDto {
  @IsOptional()
  @IsInt()
  @Min(7)
  @Max(365)
  location_retention_days?: number;

  @IsOptional()
  @IsInt()
  @Min(30)
  @Max(1825)
  trail_retention_days?: number;
}

export class UpdateMapSettingsDto {
  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(60)
  ping_interval_seconds?: number;

  @IsOptional()
  @IsInt()
  @Min(30)
  @Max(600)
  stale_after_seconds?: number;

  @IsOptional()
  @IsBoolean()
  require_driver_consent?: boolean;

  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(1440)
  tracking_link_ttl_minutes?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(72)
  tracking_link_max_hours?: number;

  @IsOptional()
  @IsIn(POD_POLICIES)
  pod_default_policy?: PodPolicy;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(120)
  otp_ttl_minutes?: number;

  @IsOptional()
  @IsInt()
  @Min(4)
  @Max(8)
  otp_length?: number;
}

/* ------------------------------ geocoding ------------------------------ */

export class GeocodeQueryDto {
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(200)
  q!: string;

  @IsOptional()
  @IsString()
  @Length(2, 2)
  country?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10)
  limit?: number;
}

export class ReverseQueryDto {
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;
}

export class ReconcileAddressDto {
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}

/* ------------------------------ routing ------------------------------ */

export class DistanceMatrixDto {
  @ValidateNested()
  @Type(() => PointDto)
  origin!: PointDto;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(25)
  @ValidateNested({ each: true })
  @Type(() => PointDto)
  destinations!: PointDto[];

  @IsOptional()
  @IsIn(TRAVEL_MODES)
  travel_mode?: TravelMode;
}

export class RouteStopDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  ref?: string;

  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(120)
  service_minutes?: number;
}

export class OptimizeRouteDto {
  @ValidateNested()
  @Type(() => PointDto)
  origin!: PointDto;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(25)
  @ValidateNested({ each: true })
  @Type(() => RouteStopDto)
  stops!: RouteStopDto[];

  @IsOptional()
  @IsBoolean()
  return_to_origin?: boolean;

  /* true = keep the given order and only compute legs / ETAs */
  @IsOptional()
  @IsBoolean()
  fixed_order?: boolean;

  @IsOptional()
  @IsIn(TRAVEL_MODES)
  travel_mode?: TravelMode;

  @IsOptional()
  @IsDateString()
  start_at?: string;

  @IsOptional()
  @IsUUID()
  trip_id?: string;
}

/* ------------------------------ tracking ------------------------------ */

export class PingDto {
  @IsUUID()
  driver_id!: string;

  @IsString()
  @MinLength(8)
  @MaxLength(100)
  client_generated_id!: string;

  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(360)
  heading?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(300)
  speed_kmh?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100000)
  accuracy_m?: number;

  @IsOptional()
  @IsDateString()
  recorded_at?: string;

  @IsOptional()
  @IsUUID()
  delivery_order_id?: string;
}

export class BatchPingDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => PingDto)
  pings!: PingDto[];
}

export class LiveQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  driver_id?: string;
}

export class HistoryQueryDto {
  @IsUUID()
  driver_id!: string;

  @IsDateString()
  from!: string;

  @IsDateString()
  to!: string;
}

export class CreateConsentDto {
  @IsUUID()
  driver_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;
}

export class ListConsentsQueryDto {
  @IsOptional()
  @IsUUID()
  driver_id?: string;
}

/* ------------------------------ tracking links ------------------------------ */

export class CreateTrackingLinkDto {
  @IsUUID()
  delivery_order_id!: string;

  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  driver_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  order_ref?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  status?: string;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  dest_lat?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  dest_lng?: number;
}

export class UpdateTrackingLinkDto {
  @IsOptional()
  @IsUUID()
  driver_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  order_ref?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  status?: string;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  dest_lat?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  dest_lng?: number;
}

/* ------------------------------ proof of delivery ------------------------------ */

export class SetPodPolicyDto {
  @IsIn(POD_POLICIES)
  policy!: PodPolicy;
}

/* multipart/form-data: every value arrives as a string */
export class CaptureProofDto {
  @IsUUID()
  delivery_order_id!: string;

  @IsUUID()
  branch_id!: string;

  @IsIn(POD_KINDS)
  kind!: PodKind;

  @IsOptional()
  @IsUUID()
  driver_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  recipient_name?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number;
}

export class IssueOtpDto {
  @IsUUID()
  delivery_order_id!: string;

  @IsUUID()
  branch_id!: string;

  @Transform(trim)
  @Matches(/^\+?[0-9]{8,15}$/, { message: 'phone must be 8-15 digits' })
  phone!: string;
}

export class VerifyOtpDto {
  @IsUUID()
  delivery_order_id!: string;

  @Matches(/^[0-9]{4,8}$/)
  code!: string;

  @IsOptional()
  @IsUUID()
  driver_id?: string;
}

export class ProofStatusQueryDto {
  @IsUUID()
  branch_id!: string;
}

export class CloseTrackingLinkDto {
  @IsIn(['delivered', 'cancelled', 'failed', 'returned'])
  status!: string;
}
