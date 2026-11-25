import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class OpenShiftDto {
  @IsUUID()
  terminal_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  client_generated_id?: string;
}

export class OpenCashSessionDto {
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(99999999)
  opening_float!: number;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(3)
  currency_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  client_generated_id?: string;
}

export class CashMovementDto {
  @IsIn(['cash_in', 'cash_out'])
  movement_type!: 'cash_in' | 'cash_out';

  @IsNumber({ maxDecimalPlaces: 4 })
  @IsPositive()
  @Max(99999999)
  amount!: number;

  @IsString()
  @MaxLength(30)
  reason_code!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason_note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  client_generated_id?: string;
}

export class RejectMovementDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class DenominationDto {
  @IsNumber({ maxDecimalPlaces: 4 })
  @IsPositive()
  denomination!: number;

  @IsInt()
  @Min(0)
  @Max(1000000)
  count!: number;
}

export class BlindCountDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => DenominationDto)
  denomination_breakdown!: DenominationDto[];

  @IsOptional()
  @IsString()
  @MaxLength(64)
  client_generated_id?: string;
}

export class ApproveVarianceDto {
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  resolution_note!: string;
}

export class SetSesPolicyDto {
  @IsUUID()
  branch_id!: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  threshold_amount!: number;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  payout_approval_threshold!: number;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  large_cash_in_threshold!: number;
}

export class PolicyQueryDto {
  @IsUUID()
  branch_id!: string;
}

export class ListShiftsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['open', 'closed'])
  status?: 'open' | 'closed';

  @IsOptional()
  @IsString()
  @MaxLength(10)
  business_date?: string;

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

export class ListCashSessionsQueryDto {
  @IsOptional()
  @IsUUID()
  shift_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['open', 'closed', 'variance_flagged', 'reconciled'])
  status?: string;
}
