import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  Matches,
  Max,
  Min,
} from 'class-validator';

export class ListExchangeRatesQueryDto {
  @IsOptional()
  @Matches(/^[A-Z]{3}$/)
  currency_code?: string;

  @IsOptional()
  @IsDateString()
  date_from?: string;

  @IsOptional()
  @IsDateString()
  date_to?: string;

  @IsOptional()
  @IsIn(['manual', 'api'])
  source?: 'manual' | 'api';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}

/*
 * POST /organization/exchange-rates — 1 from = rate to.
 */
export class CreateExchangeRateDto {
  @Matches(/^[A-Z]{3}$/)
  from_currency_code!: string;

  @Matches(/^[A-Z]{3}$/)
  to_currency_code!: string;

  @IsNumber({ maxDecimalPlaces: 8 })
  @Min(0.00000001)
  @Max(100000000)
  rate!: number;

  @IsOptional()
  @IsDateString()
  rate_date?: string;
}

export class ResolveRateQueryDto {
  @Matches(/^[A-Z]{3}$/)
  from!: string;

  @IsOptional()
  @Matches(/^[A-Z]{3}$/)
  to?: string;

  @IsOptional()
  @IsDateString()
  date?: string;
}

export class UpdateFxSettingsDto {
  @IsOptional()
  @IsBoolean()
  auto_fetch?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(24)
  fetch_interval_hours?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(30)
  max_stale_days?: number;
}
