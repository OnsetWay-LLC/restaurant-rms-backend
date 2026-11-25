import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { DEPRECIATION_METHODS } from '../fixed-assets.types';
import type { DepreciationMethod } from '../fixed-assets.types';

const AMOUNT_RE = /^\d{1,14}(\.\d{1,4})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export class CreateFaCategoryDto {
  @IsUUID()
  book_branch_id!: string;

  @IsString()
  @MaxLength(40)
  code!: string;

  @IsString()
  @MaxLength(200)
  name_ar!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_en?: string;

  @IsOptional()
  @IsIn(DEPRECIATION_METHODS)
  default_method?: DepreciationMethod;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1200)
  default_life_months?: number;

  @IsUUID()
  asset_account_id!: string;

  @IsUUID()
  accumulated_account_id!: string;

  @IsUUID()
  expense_account_id!: string;

  @IsOptional()
  @IsUUID()
  gain_loss_account_id?: string;
}

export class UpdateFaCategoryDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_en?: string;

  @IsOptional()
  @IsIn(DEPRECIATION_METHODS)
  default_method?: DepreciationMethod;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1200)
  default_life_months?: number;

  @IsOptional()
  @IsUUID()
  asset_account_id?: string;

  @IsOptional()
  @IsUUID()
  accumulated_account_id?: string;

  @IsOptional()
  @IsUUID()
  expense_account_id?: string;

  @IsOptional()
  @IsUUID()
  gain_loss_account_id?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class ListFaCategoriesQueryDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;
}

export class UpdateFaSettingsDto {
  @IsOptional()
  @IsBoolean()
  depreciation_job_enabled?: boolean;

  @IsOptional()
  @IsIn(['per_branch', 'per_asset'])
  detail_policy?: 'per_branch' | 'per_asset';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(28)
  job_day?: number;
}

export class AcquisitionPostingDto {
  /* credit side of the acquisition entry (cash, bank or supplier account) */
  @IsUUID()
  offset_account_id!: string;
}

export class CreateFixedAssetDto {
  @IsUUID()
  branch_id!: string;

  @IsUUID()
  category_id!: string;

  @IsString()
  @MaxLength(200)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  serial_no?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  @Matches(DATE_RE, { message: 'acquisition_date must be YYYY-MM-DD' })
  acquisition_date!: string;

  @IsOptional()
  @Matches(DATE_RE, { message: 'in_service_date must be YYYY-MM-DD' })
  in_service_date?: string;

  @Matches(AMOUNT_RE, {
    message: 'acquisition_cost must be a decimal (max 4 places)',
  })
  acquisition_cost!: string;

  @IsOptional()
  @Matches(AMOUNT_RE, {
    message: 'salvage_value must be a decimal (max 4 places)',
  })
  salvage_value?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1200)
  useful_life_months?: number;

  @IsOptional()
  @IsIn(DEPRECIATION_METHODS)
  depreciation_method?: DepreciationMethod;

  @IsOptional()
  @Matches(/^\d(\.\d{1,3})?$/, {
    message: 'declining_factor must be between 0.1 and 5',
  })
  declining_factor?: string;

  @IsOptional()
  @IsUUID()
  cost_center_id?: string;

  /* post the acquisition entry: debit the asset account, credit this account */
  @IsOptional()
  @ValidateNested()
  @Type(() => AcquisitionPostingDto)
  acquisition_posting?: AcquisitionPostingDto;
}

export class UpdateFixedAssetDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  serial_no?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  @IsOptional()
  @IsUUID()
  cost_center_id?: string;

  /* the fields below are locked after the first posted depreciation (BR-ACC-08) */
  @IsOptional()
  @Matches(AMOUNT_RE)
  acquisition_cost?: string;

  @IsOptional()
  @Matches(AMOUNT_RE)
  salvage_value?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1200)
  useful_life_months?: number;

  @IsOptional()
  @IsIn(DEPRECIATION_METHODS)
  depreciation_method?: DepreciationMethod;

  @IsOptional()
  @Matches(/^\d(\.\d{1,3})?$/)
  declining_factor?: string;

  @IsOptional()
  @Matches(DATE_RE)
  in_service_date?: string;

  @IsOptional()
  @Matches(DATE_RE)
  acquisition_date?: string;
}

export class ListFixedAssetsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  category_id?: string;

  @IsOptional()
  @IsIn(['active', 'fully_depreciated', 'disposal_pending', 'disposed'])
  status?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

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

export class AdjustAssetCostDto {
  /* cost increase (improvement / capitalised cost) */
  @Matches(AMOUNT_RE, { message: 'amount must be a positive decimal' })
  amount!: string;

  @IsUUID()
  offset_account_id!: string;

  @Matches(DATE_RE, { message: 'effective_date must be YYYY-MM-DD' })
  effective_date!: string;

  @IsString()
  @MaxLength(500)
  reason!: string;
}

export class DisposeAssetDto {
  @Matches(DATE_RE, { message: 'disposal_date must be YYYY-MM-DD' })
  disposal_date!: string;

  @IsOptional()
  @Matches(AMOUNT_RE, { message: 'proceeds must be a decimal (max 4 places)' })
  proceeds?: string;

  /* where the proceeds go (cash, bank or receivable); required when proceeds > 0 */
  @IsOptional()
  @IsUUID()
  proceeds_account_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class DisposalDecisionDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ListDisposalsQueryDto {
  @IsOptional()
  @IsIn(['pending', 'approved', 'rejected', 'cancelled'])
  status?: string;
}

export class RunDepreciationDto {
  @Matches(MONTH_RE, { message: 'period_month must be YYYY-MM' })
  period_month!: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsBoolean()
  dry_run?: boolean;
}

export class ListRunsQueryDto {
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

export class RegisterReportQueryDto {
  @IsOptional()
  @Matches(DATE_RE, { message: 'as_of must be YYYY-MM-DD' })
  as_of?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  category_id?: string;

  @IsOptional()
  @IsIn(['json', 'csv'])
  format?: 'json' | 'csv';
}

export class ForecastReportQueryDto {
  @IsOptional()
  @Matches(MONTH_RE, { message: 'from_month must be YYYY-MM' })
  from_month?: string;

  @IsOptional()
  @Matches(MONTH_RE, { message: 'to_month must be YYYY-MM' })
  to_month?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}
