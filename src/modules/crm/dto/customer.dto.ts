import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export const CONSENT_SOURCES = [
  'pos',
  'web',
  'mobile',
  'staff',
  'import',
] as const;
export const GENDERS = ['male', 'female', 'other'] as const;
export const SEGMENT_CODES = [
  'new',
  'active',
  'regular',
  'at_risk',
  'churned',
] as const;

/*
 * FR-CRM-001 + FR-CRM-010 — create a customer. The data-processing
 * consent is mandatory: consent_given must be true.
 */
export class CreateCustomerDto {
  @IsString()
  @MinLength(5)
  @MaxLength(25)
  phone!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(150)
  name!: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(150)
  email?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  dob?: string;

  @IsOptional()
  @IsIn(GENDERS)
  gender?: (typeof GENDERS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(50)
  acquisition_source?: string;

  /* must be exactly true; anything else is CRM_CONSENT_REQUIRED */
  @IsOptional()
  @IsBoolean()
  consent_given?: boolean;

  @IsOptional()
  @IsIn(CONSENT_SOURCES)
  consent_source?: (typeof CONSENT_SOURCES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(20)
  consent_version?: string;
}

export class UpdateCustomerDto {
  @IsOptional()
  @IsString()
  @MinLength(5)
  @MaxLength(25)
  phone?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(150)
  email?: string | null;

  @IsOptional()
  @IsDateString({ strict: true })
  dob?: string | null;

  @IsOptional()
  @IsIn(GENDERS)
  gender?: (typeof GENDERS)[number] | null;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  acquisition_source?: string | null;

  @IsOptional()
  @IsBoolean()
  is_blacklisted?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  blacklist_reason?: string | null;
}

export class ListCustomersQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @IsOptional()
  @IsIn(SEGMENT_CODES)
  segment?: (typeof SEGMENT_CODES)[number];

  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  blacklisted?: boolean;

  /* B14: only customers currently on this VIP tier */
  @IsOptional()
  @IsUUID()
  vip_tier_id?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class LookupCustomerQueryDto {
  @IsString()
  @MinLength(5)
  @MaxLength(25)
  phone!: string;
}
