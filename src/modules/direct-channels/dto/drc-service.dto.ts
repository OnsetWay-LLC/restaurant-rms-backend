import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class CatalogItemDto {
  @IsUUID() branch_id!: string;

  @IsString()
  @Matches(/^[a-z0-9_]{2,40}$/)
  code!: string;

  /* { ar: "مناديل", en: "Napkins" } */
  @IsObject() names!: Record<string, string>;

  @IsOptional() @IsString() @MaxLength(40) icon_key?: string | null;
  @IsOptional() @IsString() @MaxLength(40) group_key?: string | null;
  @IsOptional() @IsInt() @Min(1) @Max(99) default_qty?: number;
  @IsOptional() @IsInt() @Min(1) @Max(99) max_qty?: number;
  @IsOptional() @IsInt() @Min(0) @Max(9999) sort_order?: number;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

export class UpdateCatalogItemDto {
  @IsOptional() @IsObject() names?: Record<string, string>;
  @IsOptional() @IsString() @MaxLength(40) icon_key?: string | null;
  @IsOptional() @IsString() @MaxLength(40) group_key?: string | null;
  @IsOptional() @IsInt() @Min(1) @Max(99) default_qty?: number;
  @IsOptional() @IsInt() @Min(1) @Max(99) max_qty?: number;
  @IsOptional() @IsInt() @Min(0) @Max(9999) sort_order?: number;
  @IsOptional() @IsBoolean() is_active?: boolean;
}

export class ServiceSettingsDto {
  @IsOptional() @IsInt() @Min(5) @Max(600) ring_interval_seconds?: number;
  @IsOptional() @IsInt() @Min(10) @Max(3600) escalate_after_seconds?: number;
  @IsOptional() @IsInt() @Min(1) @Max(500) max_rings?: number;
  @IsOptional() @IsBoolean() allow_note?: boolean;
}

export class ServiceLineDto {
  @IsUUID() catalog_id!: string;
  @IsInt() @Min(1) @Max(99) quantity!: number;
}

export class CreateServiceCallDto {
  @IsOptional() @IsString() @MaxLength(64) device_id?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ServiceLineDto)
  items?: ServiceLineDto[];

  /* also press "call waiter" (a plain call_waiter request) */
  @IsOptional() @IsBoolean() call_waiter?: boolean;

  @IsOptional() @IsString() @MaxLength(200) note?: string;
}

export class ServiceHistoryQueryDto {
  @IsUUID() branch_id!: string;

  @IsOptional()
  @IsString()
  @Matches(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
  from?: string;
  @IsOptional()
  @IsString()
  @Matches(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
  to?: string;
  @IsOptional() @IsString() @MaxLength(40) tz?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
}
