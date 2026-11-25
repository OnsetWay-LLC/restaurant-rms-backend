import { Type } from 'class-transformer';
import {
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
} from 'class-validator';

/*
 * FR-ADV-001 — PUT /employee-advances/policy
 * branch_id omitted = the default policy of the restaurant; a branch policy
 * overrides it (is_active=false at a branch switches the policy off there).
 */
export class UpsertAdvancePolicyDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsIn(['none', 'fixed', 'percent_of_salary'])
  max_amount_type?: 'none' | 'fixed' | 'percent_of_salary';

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(100000000)
  max_amount_value?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(240)
  min_service_months?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  max_concurrent?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(60)
  max_installments?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100)
  max_percent_of_salary?: number;

  @IsOptional()
  @IsIn(['gross', 'net'])
  percentage_base?: 'gross' | 'net';

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(100000000)
  min_net_salary?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(12)
  max_deferrals?: number;

  @IsOptional()
  @IsIn(['block', 'warn'])
  enforcement?: 'block' | 'warn';
}

export class PolicyQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

/* POST /employee-advances/eligibility-check */
export class EligibilityCheckDto {
  @IsOptional()
  @IsUUID()
  employee_id?: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(10000000)
  amount!: number;
}

/* FR-ADV-010 — POST /employee-advances/requests/:id/actions/reschedule */
export class RescheduleAdvanceDto {
  @IsIn(['installments', 'single_payment', 'percent_salary'])
  plan_type!: 'installments' | 'single_payment' | 'percent_salary';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(60)
  installments_count?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100)
  percent_of_salary?: number;

  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, {
    message: 'first_due_month must be YYYY-MM',
  })
  first_due_month!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

/* FR-ADV-011 — POST /employee-advances/requests/:id/lines/:lineId/actions/defer */
export class DeferInstallmentDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(6)
  months?: number;

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

/* FR-ADV-014 */
export class DashboardQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date_from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date_to?: string;
}

export class OverdueQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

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
