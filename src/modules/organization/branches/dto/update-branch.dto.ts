import {
  ArrayMinSize,
  IsBoolean,
  ArrayUnique,
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';

import { SALES_CHANNELS } from '../../../menu/menu-config.types';
import type { SalesChannel } from '../../../menu/menu-config.types';

import type { BranchContractType, BranchStatus } from '../branches.types';

export class UpdateBranchDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(30)
  code?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsIn(['company_owned', 'franchise', 'managed_third_party'])
  contract_type?: BranchContractType;

  /*
   * O1 (FR-ORG-003): needed when the contract type of a branch that
   * already has posted journal lines changes.
   */
  @IsOptional()
  @IsBoolean()
  confirm_contract_type_change?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  contract_type_change_reason?: string;

  @IsOptional()
  @Length(3, 3)
  currency_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  timezone_code?: string;

  @IsOptional()
  @Length(2, 2)
  country_code?: string;

  @IsOptional()
  @IsIn(['active', 'inactive'])
  status?: BranchStatus;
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
