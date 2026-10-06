import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

import type { PenaltyType } from '../discipline.types';

export class LatenessTierDto {
  @IsInt()
  @Min(1)
  @Max(31)
  min_occurrences!: number;

  @IsIn(['warning', 'written_warning', 'salary_deduction'])
  penalty_type!: PenaltyType;

  /*
   * Salary days for salary_deduction (e.g. 0.5).
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(31)
  penalty_days?: number;
}

/*
 * FR-ATT-024 — PUT /attendance/lateness-policy (replaces all tiers).
 * Empty list = no lateness penalties.
 */
export class LatenessPolicyDto {
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => LatenessTierDto)
  tiers!: LatenessTierDto[];
}
