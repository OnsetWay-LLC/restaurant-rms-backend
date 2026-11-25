import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export class CreateCountryPackDto {
  @Matches(/^[A-Z]{2}$/, { message: 'country_code must be 2 capital letters' })
  country_code!: string;

  @IsString() @MinLength(2) @MaxLength(80) name_ar!: string;
  @IsString() @MinLength(2) @MaxLength(80) name_en!: string;

  @Matches(/^[A-Z]{3}$/) currency_code!: string;
  @Type(() => Number) @IsInt() @Min(0) @Max(4) currency_decimals!: number;
  @IsString() @MaxLength(10) currency_symbol_ar!: string;
  @IsString() @MaxLength(10) currency_symbol_en!: string;

  @IsString() @MaxLength(10) default_locale!: string;
  @IsString() @MaxLength(50) timezone!: string;

  @Matches(/^\+\d{1,4}$/) phone_dial_code!: string;
  @IsString() @MaxLength(120) phone_national_regex!: string;
  @IsString() @MaxLength(30) phone_example!: string;

  @IsBoolean() vat_enabled!: boolean;
  @Matches(/^\d{1,3}(\.\d{1,3})?$/) vat_standard_rate!: string;
}

export class UpdateCountryPackDto {
  @IsOptional() @IsString() @MaxLength(80) name_ar?: string;
  @IsOptional() @IsString() @MaxLength(80) name_en?: string;
  @IsOptional() @Matches(/^[A-Z]{3}$/) currency_code?: string;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(4)
  currency_decimals?: number;
  @IsOptional() @IsString() @MaxLength(10) currency_symbol_ar?: string;
  @IsOptional() @IsString() @MaxLength(10) currency_symbol_en?: string;
  @IsOptional() @IsString() @MaxLength(10) default_locale?: string;
  @IsOptional() @IsString() @MaxLength(50) timezone?: string;
  @IsOptional() @Matches(/^\+\d{1,4}$/) phone_dial_code?: string;
  @IsOptional() @IsString() @MaxLength(120) phone_national_regex?: string;
  @IsOptional() @IsString() @MaxLength(30) phone_example?: string;
  @IsOptional() @IsBoolean() vat_enabled?: boolean;
  @IsOptional() @Matches(/^\d{1,3}(\.\d{1,3})?$/) vat_standard_rate?: string;
  @IsOptional() @IsString() @MaxLength(60) vat_name_ar?: string;
  @IsOptional() @IsString() @MaxLength(60) vat_name_en?: string;
  @IsOptional() @IsString() @MaxLength(80) tax_id_label_ar?: string;
  @IsOptional() @IsString() @MaxLength(80) tax_id_label_en?: string;
  @IsOptional() @IsString() @MaxLength(120) tax_id_regex?: string | null;
  @IsOptional() @IsString() @MaxLength(20) date_format?: string;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(6)
  week_start?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  weekend_days?: number[];

  @IsOptional() @IsBoolean() rtl?: boolean;
  @IsOptional() @IsString() @MaxLength(40) e_invoicing_system?: string | null;
  @IsOptional() @IsObject() document_labels?: Record<string, unknown>;
  @IsOptional() @IsArray() @ArrayMaxSize(40) payment_methods?: Record<
    string,
    unknown
  >[];

  /* date from which the new version applies (default: today) */
  @IsOptional() @Matches(DATE) effective_from?: string;
}

export class PublishPackDto {
  @IsString() @MinLength(5) @MaxLength(500) legal_review_note!: string;
}

export class PhoneNormalizeDto {
  @Matches(/^[A-Z]{2}$/) country_code!: string;
  @IsString() @MinLength(5) @MaxLength(25) phone!: string;
}

export class ListProvidersQueryDto {
  @IsOptional() @Matches(/^[A-Z]{2}$/) country_code?: string;
  @IsOptional() @IsIn(['true', 'false']) enabled?: string;
}

export class UpdateProviderDto {
  @IsOptional() @IsBoolean() is_enabled?: boolean;

  /* NOT secrets: display hints (merchant label, statement descriptor ...). Keys live in pay_provider_configs. */
  @IsOptional() @IsObject() public_config?: Record<string, unknown>;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(60)
  @Matches(/^[A-Z]{2}$/, { each: true })
  countries?: string[];
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(9999)
  sort_order?: number;
}

export class CreateProviderDto {
  @Matches(/^[a-z][a-z0-9_]{1,29}$/) provider_code!: string;
  @IsString() @MinLength(2) @MaxLength(80) name_ar!: string;
  @IsString() @MinLength(2) @MaxLength(80) name_en!: string;
  @IsIn([
    'card_gateway',
    'scheme',
    'wallet',
    'instant_transfer',
    'bnpl',
    'aggregator',
  ])
  kind!: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(60)
  @Matches(/^[A-Z]{2}$/, { each: true })
  countries?: string[];
}

export class MethodsQueryDto {
  @Matches(/^[A-Z]{2}$/) country_code!: string;
}
