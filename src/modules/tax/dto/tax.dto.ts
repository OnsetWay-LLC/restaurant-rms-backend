import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDateString,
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
  ValidateIf,
} from 'class-validator';

import {
  SERVICE_CHARGE_TREATMENTS,
  TAX_BASES,
  TAX_CHANNELS,
  TAX_PERIOD_MONTHS,
  TAX_TREATMENTS,
} from '../tax.types';
import type {
  ServiceChargeTreatment,
  TaxBasis,
  TaxChannel,
  TaxTreatment,
} from '../tax.types';

/*
 * Optional, but null is rejected (400) instead of reaching the database
 * (a NOT NULL column or a .length on null gave a 500).
 */
const NotNullIfSent = () =>
  ValidateIf((_object: unknown, value: unknown) => value !== undefined);

const upper = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().toUpperCase() : value;

const toBool = ({ value }: { value: unknown }) =>
  value === true || value === 'true';

/*
 * PUT /tax/settings — every field optional. Send null to clear a
 * nullable value.
 */
export class UpdateTaxSettingsDto {
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsIn(TAX_BASES)
  tax_basis?: TaxBasis | null;

  @NotNullIfSent()
  @IsBoolean()
  price_includes_tax?: boolean;

  /*
   * Required (true) when price_includes_tax changes after it was set:
   * it changes what the customer pays.
   */
  @NotNullIfSent()
  @IsBoolean()
  confirm_price_mode_change?: boolean;

  @NotNullIfSent()
  @IsBoolean()
  service_charge_enabled?: boolean;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  @Max(100)
  service_charge_rate?: number | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsBoolean()
  service_charge_taxable?: boolean | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsIn(SERVICE_CHARGE_TREATMENTS)
  service_charge_treatment?: ServiceChargeTreatment | null;

  @NotNullIfSent()
  @IsArray()
  @ArrayUnique()
  @IsIn(TAX_CHANNELS, { each: true })
  service_charge_channels?: TaxChannel[];

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsIn(TAX_PERIOD_MONTHS)
  tax_period_months?: number | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsDateString({ strict: true })
  tax_period_start_date?: string | null;
}

export class ExemptItemsDto {
  @IsArray()
  @ArrayMaxSize(2000)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  item_ids!: string[];
}

export class CreateTaxGroupDto {
  @Transform(upper)
  @IsString()
  @Matches(/^[A-Z0-9_]{1,40}$/, {
    message: 'code may only contain A-Z, 0-9 and underscore (max 40).',
  })
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  description?: string;

  @IsIn(TAX_TREATMENTS)
  tax_treatment!: TaxTreatment;
}

export class UpdateTaxGroupDto {
  @NotNullIfSent()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(300)
  description?: string | null;

  @NotNullIfSent()
  @IsBoolean()
  is_active?: boolean;
}

export class ListTaxGroupsQueryDto {
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  include_inactive?: boolean;
}

export class CreateTaxRateDto {
  @IsUUID()
  tax_group_id!: string;

  @Transform(upper)
  @IsString()
  @Matches(/^[A-Z]{2}$/, { message: 'country_code must be ISO 3166 alpha-2.' })
  country_code!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(100)
  rate_value!: number;

  @IsDateString({ strict: true })
  effective_from!: string;
}

export class ListTaxRatesQueryDto {
  @IsOptional()
  @IsUUID()
  tax_group_id?: string;

  @IsOptional()
  @Transform(upper)
  @Matches(/^[A-Z]{2}$/)
  country_code?: string;

  /*
   * Only the rates in effect on this date.
   */
  @IsOptional()
  @IsDateString({ strict: true })
  as_of?: string;

  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  include_cancelled?: boolean;
}

export class CreateBranchRateDto {
  @IsUUID()
  tax_group_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(100)
  rate_value!: number;

  @IsDateString({ strict: true })
  effective_from!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  reason!: string;
}

export class AsOfQueryDto {
  @IsOptional()
  @IsDateString({ strict: true })
  as_of?: string;
}

export class ListOverridesQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  /*
   * Default true: only the active and scheduled overrides.
   */
  @IsOptional()
  @Transform(({ value }) => value !== false && value !== 'false')
  @IsBoolean()
  current_only?: boolean;
}

export class UpdateBranchTaxConfigDto {
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  tax_registration_number?: string | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  commercial_registration_number?: string | null;

  /*
   * Free code for now (e.g. JOFOTARA, ZATCA); the e-invoicing module
   * will use it later.
   */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Transform(upper)
  @IsString()
  @Matches(/^[A-Z0-9_]{1,30}$/)
  einvoice_system?: string | null;

  /*
   * T-3: an invoice exemption up to this tax amount (branch currency)
   * is approved at once; above it, or when null, it needs
   * tax.exemption.approve.
   */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  exemption_approval_threshold?: number | null;
}

export class UpdateChannelGroupDto {
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  tax_group_id!: string | null;
}

export class TaxAuditQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(40)
  entity?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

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
