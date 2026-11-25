import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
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

import { PageQueryDto } from '../../ops/dto/ops.dto';
import {
  ADAPTER_CODES,
  AUTH_MODES,
  OUT_ACTIONS,
  QUEUE_STATUSES,
  VERIFY_MODES,
} from '../plat.types';
import type {
  ActionSpecs,
  AdapterCode,
  AuthMode,
  PathMap,
  VerifyMode,
} from '../plat.types';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const BASE_URL = /^(https:\/\/[^\s]+|http:\/\/localhost(:\d+)?(\/[^\s]*)?)$/i;

export class UpsertAdapterConfigDto {
  /* required when the provider has no configuration yet */
  @IsOptional()
  @IsIn(ADAPTER_CODES)
  adapter?: AdapterCode;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  display_name?: string;

  @IsOptional()
  @IsIn(['sandbox', 'production'])
  environment?: 'sandbox' | 'production';

  @IsOptional()
  @Matches(BASE_URL, {
    message: 'base_url must be https:// (http only for localhost)',
  })
  @MaxLength(300)
  base_url?: string;

  @IsOptional()
  @IsIn(AUTH_MODES)
  auth_mode?: AuthMode;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  api_key_header_name?: string;

  @IsOptional()
  @Matches(BASE_URL, {
    message: 'token_url must be https:// (http only for localhost)',
  })
  @MaxLength(300)
  token_url?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  client_id?: string;

  @IsOptional()
  @IsIn(VERIFY_MODES)
  verify_mode?: VerifyMode;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  signature_header?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  event_id_path?: string;

  /* partial override of the adapter default path map (validated in the service) */
  @IsOptional()
  @IsObject()
  path_map?: PathMap;

  /* partial override of the adapter default outbound endpoints (validated in the service) */
  @IsOptional()
  @IsObject()
  endpoints?: ActionSpecs;

  @IsOptional()
  @IsInt()
  @Min(1000)
  @Max(60000)
  timeout_ms?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10)
  max_retries?: number;

  @IsOptional()
  @IsBoolean()
  menu_sync_enabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1440)
  menu_sync_interval_minutes?: number;
}

export class TestConnectionDto {
  /* GET path appended to base_url; default "/" */
  @IsOptional()
  @IsString()
  @Matches(/^\//, { message: 'path must start with /' })
  @MaxLength(200)
  path?: string;
}

export class PreviewNormalizeDto {
  @IsObject()
  payload!: Record<string, unknown>;
}

export class CommissionRuleInstallDto {
  /* the contract rate; there is no safe default */
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(100)
  rate_percent!: number;

  @IsOptional()
  @IsIn([
    'net_before_tax',
    'gross_after_tax',
    'including_delivery_fee',
    'after_promotions',
  ])
  commission_base?:
    | 'net_before_tax'
    | 'gross_after_tax'
    | 'including_delivery_fee'
    | 'after_promotions';

  @Matches(DATE, { message: 'effective_from must be YYYY-MM-DD' })
  effective_from!: string;
}

export class ListQueueQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  provider_id?: string;

  @IsOptional()
  @IsIn(QUEUE_STATUSES)
  status?: (typeof QUEUE_STATUSES)[number];

  @IsOptional()
  @IsIn(OUT_ACTIONS)
  action?: (typeof OUT_ACTIONS)[number];
}

export class RunMenuSyncDto {
  @IsUUID()
  provider_id!: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  /* true = push the full menu (names, prices, availability) */
  @IsOptional()
  @IsBoolean()
  full?: boolean;
}

export class MenuSyncQueryDto {
  @IsUUID()
  provider_id!: string;

  @IsUUID()
  branch_id!: string;
}

export class StockReturnDto {
  /* resellable = back into stock; waste = the food is thrown away (no stock movement) */
  @IsIn(['resellable', 'waste'])
  disposition!: 'resellable' | 'waste';

  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

export class ManualItemRatingDto {
  @IsString()
  @MaxLength(100)
  code!: string;

  @IsInt()
  @Min(1)
  @Max(5)
  stars!: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}

export class ManualRatingDto {
  @IsUUID()
  provider_id!: string;

  @IsString()
  @MaxLength(100)
  external_order_id!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  order_stars?: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ManualItemRatingDto)
  items?: ManualItemRatingDto[];
}

export class ListRatingsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  provider_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['order', 'item'])
  scope?: 'order' | 'item';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  max_stars?: number;

  @IsOptional()
  @Matches(DATE, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(DATE, { message: 'to must be YYYY-MM-DD' })
  to?: string;
}
