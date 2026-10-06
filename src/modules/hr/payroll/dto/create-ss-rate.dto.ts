import {
  IsDateString,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * FR-HRM-011 / 020 — POST /hr/social-security-rates
 * Percentages (7.5 = 7.5%). A change is a new row from a date
 * (BR-HRM-25); rows are never edited or deleted.
 */
export class CreateSsRateDto {
  @IsDateString({ strict: true })
  effective_from!: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(100)
  employee_rate!: number;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(100)
  employer_rate!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
