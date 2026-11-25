import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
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

import { CNX_AUTH_TYPES, CNX_METHODS, CNX_TRANSFORMS } from '../cnx.types';
import type { CnxAuthType, CnxMethod, CnxTransform } from '../cnx.types';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

export class MappingRuleDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  to!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  from?: string;

  @IsOptional()
  value?: unknown;

  @IsOptional()
  default?: unknown;

  @IsOptional()
  @IsIn(CNX_TRANSFORMS)
  transform?: CnxTransform;

  @IsOptional()
  @IsBoolean()
  required?: boolean;
}

export class CreateConnectorDto {
  @Transform(trim)
  @Matches(/^[a-z0-9][a-z0-9_-]{1,59}$/, {
    message: 'code: lowercase letters, digits, - and _ (2-60)',
  })
  code!: string;

  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  description?: string;

  @Transform(trim)
  @IsString()
  @MaxLength(500)
  @Matches(/^https?:\/\//i, { message: 'base_url must start with https://' })
  base_url!: string;

  @IsOptional()
  @IsIn(CNX_AUTH_TYPES)
  auth_type?: CnxAuthType;

  /* non-secret settings: header_name, param_name, token_url, scope, client_auth */
  @IsOptional()
  @IsObject()
  auth_config?: Record<string, unknown>;

  @IsOptional()
  @IsObject()
  default_headers?: Record<string, string>;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(500)
  @Max(60000)
  timeout_ms?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(5)
  retry_max?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(50)
  @Max(30000)
  retry_backoff_ms?: number;
}

export class UpdateConnectorDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  @Matches(/^https?:\/\//i, { message: 'base_url must start with https://' })
  base_url?: string;

  @IsOptional()
  @IsIn(CNX_AUTH_TYPES)
  auth_type?: CnxAuthType;

  @IsOptional()
  @IsObject()
  auth_config?: Record<string, unknown>;

  @IsOptional()
  @IsObject()
  default_headers?: Record<string, string>;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(500)
  @Max(60000)
  timeout_ms?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(5)
  retry_max?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(50)
  @Max(30000)
  retry_backoff_ms?: number;
}

export class SetCredentialsDto {
  /* api_key | token | username + password | client_id + client_secret, depending on auth_type */
  @IsObject()
  values!: Record<string, string>;
}

export class CreateEndpointDto {
  @Transform(trim)
  @Matches(/^[a-z0-9][a-z0-9_-]{1,59}$/, {
    message: 'code: lowercase letters, digits, - and _ (2-60)',
  })
  code!: string;

  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsIn(CNX_METHODS)
  method?: CnxMethod;

  @Transform(trim)
  @IsString()
  @MaxLength(500)
  @Matches(/^\//, { message: 'path must start with /' })
  path!: string;

  @IsOptional()
  @IsObject()
  query_template?: Record<string, unknown>;

  @IsOptional()
  @IsObject()
  headers_template?: Record<string, unknown>;

  /* object or array with {{input.x}} / {{mapped.x}} placeholders */
  @IsOptional()
  body_template?: unknown;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => MappingRuleDto)
  request_mapping?: MappingRuleDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => MappingRuleDto)
  response_mapping?: MappingRuleDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsInt({ each: true })
  @Min(100, { each: true })
  @Max(599, { each: true })
  success_statuses?: number[];

  @IsOptional()
  @IsBoolean()
  idempotent?: boolean;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class UpdateEndpointDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsIn(CNX_METHODS)
  method?: CnxMethod;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  @Matches(/^\//, { message: 'path must start with /' })
  path?: string;

  @IsOptional()
  @IsObject()
  query_template?: Record<string, unknown>;

  @IsOptional()
  @IsObject()
  headers_template?: Record<string, unknown>;

  @IsOptional()
  body_template?: unknown;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => MappingRuleDto)
  request_mapping?: MappingRuleDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => MappingRuleDto)
  response_mapping?: MappingRuleDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsInt({ each: true })
  @Min(100, { each: true })
  @Max(599, { each: true })
  success_statuses?: number[];

  @IsOptional()
  @IsBoolean()
  idempotent?: boolean;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class CallEndpointDto {
  @Transform(trim)
  @IsString()
  @MaxLength(60)
  endpoint_code!: string;

  @IsOptional()
  @IsObject()
  input?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  correlation_id?: string;
}

export class TestEndpointDto {
  @IsOptional()
  @IsObject()
  input?: Record<string, unknown>;

  /* true = show the request that would be sent, send nothing */
  @IsOptional()
  @IsBoolean()
  dry_run?: boolean;
}

export class ListLogsQueryDto {
  @IsOptional()
  @IsUUID()
  connector_id?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  ok?: string;

  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}
