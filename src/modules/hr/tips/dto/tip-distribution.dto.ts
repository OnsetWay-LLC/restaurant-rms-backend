import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export class RoleWeightDto {
  @IsUUID()
  position_id!: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100)
  weight_percent!: number;
}

/* FR-HRM-018 — PUT /hr/tip-distribution-settings */
export class UpdateTipSettingsDto {
  @IsUUID()
  branch_id!: string;

  @IsIn(['equal', 'by_hours_worked', 'by_role_weight'])
  method!: 'equal' | 'by_hours_worked' | 'by_role_weight';

  @IsOptional()
  @IsBoolean()
  include_service_charge?: boolean;

  /* by_role_weight: the weights must add up to exactly 100 (BR-HRM-23) */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => RoleWeightDto)
  role_weights?: RoleWeightDto[];
}

export class TipSettingsQueryDto {
  @IsUUID()
  branch_id!: string;
}

/* POST /hr/tip-distributions and /hr/tip-distributions/preview */
export class CreateTipDistributionDto {
  @IsUUID()
  branch_id!: string;

  @Matches(DATE, { message: 'period_start must be YYYY-MM-DD' })
  period_start!: string;

  @Matches(DATE, { message: 'period_end must be YYYY-MM-DD' })
  period_end!: string;

  /* payroll month that pays it (default: the month of period_end) */
  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, {
    message: 'payroll_month must be YYYY-MM',
  })
  payroll_month?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class CancelTipDistributionDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class ListTipDistributionsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['draft', 'approved', 'cancelled'])
  status?: 'draft' | 'approved' | 'cancelled';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
