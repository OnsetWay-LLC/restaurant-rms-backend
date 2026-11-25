import { Type } from 'class-transformer';
import {
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class UpdateFranchiseSettingsDto {
  @IsOptional()
  @IsUUID()
  royalty_revenue_account_id?: string | null;

  @IsOptional()
  @IsUUID()
  receivable_account_id?: string | null;
}

export class SetBranchRateDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(100)
  rate_percent!: number;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  effective_from!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class CalculateRunDto {
  @IsUUID()
  branch_id!: string;

  /* YYYY-MM */
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/)
  period_month!: string;
}

export class ReverseRunDto {
  @IsString()
  @MaxLength(300)
  reason!: string;
}

export class ListRunsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Matches(/^(draft|posted|reversed)$/)
  status?: string;

  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/)
  period_month?: string;
}
