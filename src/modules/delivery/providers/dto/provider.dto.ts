import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

import { INTEGRATION_MODES, PROVIDER_TYPES } from '../providers.types';
import type { IntegrationMode, ProviderType } from '../providers.types';

export class ProviderContactDto {
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(150)
  name?: string | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(30)
  phone?: string | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsEmail()
  @MaxLength(150)
  email?: string | null;
}

const CODE = /^[A-Za-z0-9_-]{2,40}$/;

/*
 * FR-DLV-009 — POST /delivery/providers
 */
export class CreateProviderDto {
  @Matches(CODE, { message: 'code: 2–40 letters, digits, _ or -' })
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;

  @IsIn(PROVIDER_TYPES)
  provider_type!: ProviderType;

  @IsOptional()
  @IsIn(INTEGRATION_MODES)
  integration_mode?: IntegrationMode;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  tax_number?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => ProviderContactDto)
  contact?: ProviderContactDto;

  @IsOptional()
  @IsUUID()
  receivable_account_id?: string;

  @IsOptional()
  @IsUUID()
  commission_expense_account_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

export class UpdateProviderDto {
  @IsOptional()
  @Matches(CODE, { message: 'code: 2–40 letters, digits, _ or -' })
  code?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsIn(PROVIDER_TYPES)
  provider_type?: ProviderType;

  @IsOptional()
  @IsIn(INTEGRATION_MODES)
  integration_mode?: IntegrationMode;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(50)
  tax_number?: string | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => ProviderContactDto)
  contact?: ProviderContactDto;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsUUID()
  receivable_account_id?: string | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsUUID()
  commission_expense_account_id?: string | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(2000)
  notes?: string | null;

  /* false = no new orders (settlements stay open) */
  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class ListProvidersQueryDto {
  @IsOptional()
  @IsIn(['true', 'false'])
  is_active?: 'true' | 'false';

  @IsOptional()
  @IsIn(['active', 'archived', 'all'])
  status?: 'active' | 'archived' | 'all';

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class ProviderBranchDto {
  @IsUUID()
  branch_id!: string;

  /* the branch (store) id on the platform */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(100)
  external_store_id?: string | null;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

/*
 * PUT /delivery/providers/:id/branches — replaces the list.
 */
export class ProviderBranchesDto {
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ProviderBranchDto)
  branches!: ProviderBranchDto[];
}

/*
 * POST /delivery/providers/:id/terms — a new version of the contract
 * terms from effective_from (the previous one ends the day before).
 */
export class ProviderTermsDto {
  @IsIn(['weekly', 'biweekly', 'monthly'])
  settlement_cycle!: 'weekly' | 'biweekly' | 'monthly';

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  settlement_grace_days?: number;

  @IsIn(['provider_collects', 'restaurant_collects'])
  collection_mode!: 'provider_collects' | 'restaurant_collects';

  @IsIn(['taxable', 'exempt'])
  commission_tax_treatment!: 'taxable' | 'exempt';

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(100)
  commission_tax_rate?: number;

  /* FR-DLV-012 — allowed price difference with the platform list */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  price_tolerance?: number;

  /* default today; not in the past (except the very first terms) */
  @IsOptional()
  @IsDateString()
  effective_from?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;
}

/*
 * PUT /delivery/providers/:id/credentials — null clears a value.
 */
export class ProviderCredentialsDto {
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MinLength(4)
  @MaxLength(2000)
  api_key?: string | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MinLength(4)
  @MaxLength(2000)
  webhook_secret?: string | null;
}
