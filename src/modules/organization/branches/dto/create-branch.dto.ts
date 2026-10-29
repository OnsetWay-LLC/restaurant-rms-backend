import {
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsNumber,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';

import { SALES_CHANNELS } from '../../../menu/menu-config.types';
import type { SalesChannel } from '../../../menu/menu-config.types';

import type { BranchContractType } from '../branches.types';

export class CreateBranchDto {
  @IsOptional()
  @IsUUID()
  parent_branch_id?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(30)
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;

  @IsString()
  @IsIn(['company_owned', 'franchise', 'managed_third_party'])
  contract_type!: BranchContractType;

  @IsOptional()
  @IsBoolean()
  is_head_office?: boolean;

  @IsString()
  @Length(3, 3)
  currency_code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  timezone_code!: string;

  @IsString()
  @Length(2, 2)
  country_code!: string;

  /*
   * Every branch is its own taxpayer: its own tax number and commercial
   * registration, unique across branches (two branches can never share
   * one). Stored in tax_branch_config.
   */
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  tax_registration_number!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  commercial_registration_number!: string;

  /*
   * Frontend issue 2.9 — the channels this branch sells on (default:
   * all). The branch menu refuses the others (422 CHANNEL_NOT_ENABLED).
   */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsIn(SALES_CHANNELS, { each: true })
  sales_channels?: SalesChannel[];

  /*
   * Branch location (both or neither) — delivery radius zones.
   */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(-90)
  @Max(90)
  latitude?: number | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(-180)
  @Max(180)
  longitude?: number | null;
}
