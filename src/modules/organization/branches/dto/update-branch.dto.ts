import {
  IsIn,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  MinLength,
} from 'class-validator';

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
}
