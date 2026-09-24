import {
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
}
