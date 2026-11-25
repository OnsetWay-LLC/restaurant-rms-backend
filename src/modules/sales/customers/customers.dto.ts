import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { PageQueryDto } from '../common/sal-paging';
import { CUSTOMER_STATUSES, CUSTOMER_TYPES } from '../sales.constants';

export class ContactDto {
  @IsString()
  @MinLength(1)
  @MaxLength(150)
  full_name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  role?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(150)
  email?: string;

  @IsOptional()
  @IsBoolean()
  is_primary?: boolean;
}

export class UpdateContactDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(150)
  full_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  role?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(150)
  email?: string;

  @IsOptional()
  @IsBoolean()
  is_primary?: boolean;
}

export class CreateSalCustomerDto {
  @IsIn(CUSTOMER_TYPES)
  customer_type!: (typeof CUSTOMER_TYPES)[number];

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  legal_name_ar!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  legal_name_en?: string;

  /* required (and unique) for a company */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  tax_registration_no?: string;

  @IsOptional()
  @IsObject()
  billing_address?: Record<string, unknown>;

  @IsOptional()
  @IsObject()
  shipping_address?: Record<string, unknown>;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  payment_terms_days?: number;

  @IsOptional()
  @IsString()
  @Length(3, 3)
  default_currency_code?: string;

  /* needs sal.credit_limit.manage */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  credit_limit?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(1)
  @Max(100)
  credit_warning_threshold_pct?: number;

  @IsOptional()
  @IsUUID()
  sales_rep_user_id?: string;

  @IsOptional()
  @IsUUID()
  collector_user_id?: string;

  @IsOptional()
  @IsUUID()
  linked_crm_customer_id?: string;

  @IsOptional()
  @IsBoolean()
  house_account_enabled?: boolean;

  @IsOptional()
  @IsUUID()
  tax_exemption_id?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ContactDto)
  contacts?: ContactDto[];
}

export class UpdateSalCustomerDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  legal_name_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  legal_name_en?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  tax_registration_no?: string;

  @IsOptional()
  @IsObject()
  billing_address?: Record<string, unknown>;

  @IsOptional()
  @IsObject()
  shipping_address?: Record<string, unknown>;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  payment_terms_days?: number;

  @IsOptional()
  @IsString()
  @Length(3, 3)
  default_currency_code?: string;

  @IsOptional()
  @IsUUID()
  sales_rep_user_id?: string;

  @IsOptional()
  @IsUUID()
  collector_user_id?: string;

  @IsOptional()
  @IsIn(CUSTOMER_STATUSES)
  status?: (typeof CUSTOMER_STATUSES)[number];

  /* required when the status becomes blacklisted */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  blacklist_reason?: string;

  /* null unlinks */
  @IsOptional()
  @IsUUID()
  linked_crm_customer_id?: string | null;

  @IsOptional()
  @IsBoolean()
  house_account_enabled?: boolean;

  @IsOptional()
  @IsUUID()
  tax_exemption_id?: string | null;
}

export class ListSalCustomersQueryDto extends PageQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @IsOptional()
  @IsIn(CUSTOMER_STATUSES)
  status?: (typeof CUSTOMER_STATUSES)[number];

  @IsOptional()
  @IsIn(CUSTOMER_TYPES)
  customer_type?: (typeof CUSTOMER_TYPES)[number];

  @IsOptional()
  @IsUUID()
  sales_rep_user_id?: string;
}

export class SetCreditLimitDto {
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  credit_limit!: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(1)
  @Max(100)
  credit_warning_threshold_pct?: number;
}

export class CreditOverrideDto {
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  reason!: string;

  /* the most the next document may add; empty = no cap */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  max_amount?: number;
}
