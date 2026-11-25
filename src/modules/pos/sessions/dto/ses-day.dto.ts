import { Type } from 'class-transformer';
import {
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

export class CloseBusinessDayDto {
  @IsUUID()
  branch_id!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'business_date must be YYYY-MM-DD',
  })
  business_date!: string;
}

export class ListBusinessDaysQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;
}

export class CreateHandoverDto {
  /* exactly one of the two sources */
  @IsOptional()
  @IsUUID()
  cash_session_id?: string;

  @IsOptional()
  @IsUUID()
  business_day_id?: string;

  @IsUUID()
  received_by!: string;

  /* defaults to the counted amount */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(999999999)
  amount?: number;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  difference_reason?: string;
}

export class LinkDepositDto {
  @IsUUID()
  bank_deposit_id!: string;
}

export class ListHandoversQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['pending_deposit', 'deposited'])
  status?: 'pending_deposit' | 'deposited';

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
