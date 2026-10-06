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
 * FR-HRM-003 — POST /hr/employees/:id/contracts
 * end_date: required for fixed_term and probation, not allowed for
 * permanent, optional for part_time.
 * allowances: { "housing": 50, "transport": 25 } (each ≥ 0).
 */
export class CreateContractDto {
  @IsIn(CONTRACT_TYPES)
  contract_type!: ContractType;

  @IsDateString({ strict: true })
  start_date!: string;

  @IsOptional()
  @IsDateString({ strict: true })
  end_date?: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  base_salary!: number;

  @IsOptional()
  @IsObject()
  allowances?: ContractAllowances;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
