import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { SCALE_PROTOCOLS, WEIGHT_UNITS } from '../scl.types';
import type { ScaleProtocol, WeightUnit } from '../scl.types';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

const asText = ({ value }: { value: unknown }): unknown =>
  typeof value === 'number' ? String(value) : trim({ value });

const WEIGHT = /^-?\d{1,10}(\.\d{1,4})?$/;
const POSITIVE = /^\d{1,10}(\.\d{1,4})?$/;

export class CreateScaleDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  terminal_id?: string;

  @IsOptional()
  @IsUUID()
  device_id?: string;

  @Transform(trim)
  @Matches(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/, {
    message: 'code: letters, digits, - and _ (max 40)',
  })
  code!: string;

  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name!: string;

  @IsOptional()
  @IsIn(SCALE_PROTOCOLS)
  protocol?: ScaleProtocol;

  @IsOptional()
  @IsObject()
  protocol_config?: Record<string, unknown>;

  @IsOptional()
  @IsIn(WEIGHT_UNITS)
  unit?: WeightUnit;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(4)
  decimals?: number;

  @IsOptional()
  @Transform(asText)
  @Matches(POSITIVE)
  capacity?: string;

  @IsOptional()
  @IsBoolean()
  stable_required?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(600)
  max_age_seconds?: number;
}

export class UpdateScaleDto {
  @IsOptional()
  @IsUUID()
  terminal_id?: string | null;

  @IsOptional()
  @IsUUID()
  device_id?: string | null;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsIn(SCALE_PROTOCOLS)
  protocol?: ScaleProtocol;

  @IsOptional()
  @IsObject()
  protocol_config?: Record<string, unknown>;

  @IsOptional()
  @IsIn(WEIGHT_UNITS)
  unit?: WeightUnit;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(4)
  decimals?: number;

  @IsOptional()
  @Transform(asText)
  @Matches(POSITIVE)
  capacity?: string;

  @IsOptional()
  @IsBoolean()
  stable_required?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(600)
  max_age_seconds?: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class ListScalesQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  terminal_id?: string;
}

export class TareDto {
  /* preset = subtract a container weight in this system; device = send a tare command to the indicator */
  @IsIn(['preset', 'device'])
  mode!: 'preset' | 'device';

  @IsOptional()
  @Transform(asText)
  @Matches(POSITIVE)
  value?: string;
}

export class BridgeReadingDto {
  /* the line the scale printed (ASCII) */
  @IsOptional()
  @IsString()
  @MaxLength(400)
  raw?: string;

  /* binary frames (Toledo) as base64 */
  @IsOptional()
  @IsString()
  @MaxLength(600)
  raw_b64?: string;

  /* alternative to raw: the bridge already parsed the weight */
  @IsOptional()
  @Transform(asText)
  @Matches(WEIGHT)
  weight?: string;

  @IsOptional()
  @IsIn(WEIGHT_UNITS)
  unit?: WeightUnit;

  @IsOptional()
  @IsBoolean()
  stable?: boolean;

  @IsOptional()
  @Transform(asText)
  @Matches(POSITIVE)
  tare?: string;

  @IsOptional()
  @IsBoolean()
  overload?: boolean;

  /* idempotency: the bridge's own sequence / uuid */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  client_generated_id?: string;

  @IsOptional()
  @IsDateString()
  recorded_at?: string;
}

export class PostReadingsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => BridgeReadingDto)
  readings!: BridgeReadingDto[];
}

export class ManualReadingDto {
  @Transform(asText)
  @Matches(POSITIVE)
  weight!: string;

  @IsOptional()
  @IsIn(WEIGHT_UNITS)
  unit?: WeightUnit;

  @IsOptional()
  @Transform(asText)
  @Matches(POSITIVE)
  tare?: string;

  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  reason!: string;
}

export class WeighQueryDto {
  @IsOptional()
  @IsIn(WEIGHT_UNITS)
  unit?: WeightUnit;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(600)
  max_age_seconds?: number;
}

export class ConsumeReadingDto {
  @IsIn(['pos_line', 'goods_receipt', 'other'])
  purpose!: 'pos_line' | 'goods_receipt' | 'other';

  @IsOptional()
  @IsUUID()
  ref_id?: string;
}

export class ReadingsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class AckCommandDto {
  @IsBoolean()
  ok!: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  result?: string;
}

export class GoodsReceiptCheckDto {
  @IsUUID()
  reading_id!: string;

  @IsUUID()
  item_id!: string;

  @Transform(asText)
  @Matches(POSITIVE)
  declared_qty!: string;

  @IsIn(WEIGHT_UNITS)
  declared_unit!: WeightUnit;
}

export class ItemWeighConfigDto {
  @IsIn(['menu', 'inventory'])
  scope!: 'menu' | 'inventory';

  @IsUUID()
  item_id!: string;

  @IsOptional()
  @IsIn(WEIGHT_UNITS)
  weigh_unit?: WeightUnit;

  @IsOptional()
  @IsBoolean()
  require_scale?: boolean;

  @IsOptional()
  @Transform(asText)
  @Matches(POSITIVE)
  tare_default?: string;

  @IsOptional()
  @Transform(asText)
  @Matches(/^\d{1,3}(\.\d{1,2})?$/)
  tolerance_pct?: string;
}

export class ListItemConfigQueryDto {
  @IsOptional()
  @IsIn(['menu', 'inventory'])
  scope?: 'menu' | 'inventory';

  @IsOptional()
  @IsUUID()
  item_id?: string;
}
