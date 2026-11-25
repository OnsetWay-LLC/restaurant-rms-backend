import { Type } from 'class-transformer';
import {
  IsDateString,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/*
 * FR-ADV-002 — POST /employee-advances/requests
 * employee_id: for someone else (branch manager / HR); omitted = myself.
 */
export class CreateAdvanceDto {
  @IsOptional()
  @IsUUID()
  employee_id?: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(10000000)
  amount!: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsDateString({ strict: true })
  needed_by?: string;

  /*
   * FR-ADV-003 / BR-ADV-04 — needed to submit a request the policy marks
   * not_eligible; requires hr.advance.override_eligibility; logged.
   */
  @IsOptional()
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  override_reason?: string;
}
