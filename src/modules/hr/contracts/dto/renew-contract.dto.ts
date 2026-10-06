import {
  IsDateString,
  IsIn,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';

import { CONTRACT_TYPES } from '../contracts.types';
import type { ContractAllowances, ContractType } from '../contracts.types';

/*
 * FR-HRM-003 — POST /hr/contracts/:id/renew
 * Creates a new contract linked to the old one (previous_contract_id).
 * Missing fields are copied from the old contract.
 */
export class RenewContractDto {
  @IsOptional()
  @IsIn(CONTRACT_TYPES)
  contract_type?: ContractType;

  @IsDateString({ strict: true })
  start_date!: string;

  @IsOptional()
  @IsDateString({ strict: true })
  end_date?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  base_salary?: number;

  @IsOptional()
  @IsObject()
  allowances?: ContractAllowances;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
