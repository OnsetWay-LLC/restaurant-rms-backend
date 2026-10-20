import {
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  MaxLength,
  MinLength,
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
   * Frontend issue 2.9 — the channels this branch sells on (default:
   * all). The branch menu refuses the others (422 CHANNEL_NOT_ENABLED).
   */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsIn(SALES_CHANNELS, { each: true })
  sales_channels?: SalesChannel[];
}
