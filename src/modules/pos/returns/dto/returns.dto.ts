import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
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

import { RETURN_DISPOSITIONS } from '../returns.types';
import type { ReturnDisposition } from '../returns.types';

export const RETURN_TARGETS = [
  'original',
  'cash',
  'card',
  'wallet',
  'store_credit',
  'bank_transfer',
  'on_account',
  'loyalty_points',
  'gift_card',
] as const;

export type ReturnTarget = (typeof RETURN_TARGETS)[number];

export class ReturnLineDto {
  @IsUUID()
  line_id!: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(99999)
  quantity!: number;

  /* restock = back on the shelf, waste = thrown away, none = no stock effect */
  @IsOptional()
  @IsIn(RETURN_DISPOSITIONS)
  disposition?: ReturnDisposition;
}

/* POST pos/orders/:id/returns - a return = a refund + its stock and drawer effects */
export class CreateReturnDto {
  @IsUUID()
  terminal_id!: string;

  /* original = the tender that paid the order (largest remaining payment) */
  @IsIn(RETURN_TARGETS)
  refund_to!: ReturnTarget;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => ReturnLineDto)
  lines?: ReturnLineDto[];

  /* an amount-only return (price adjustment) never moves stock */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(99999999)
  amount?: number;

  @IsOptional()
  @IsIn(RETURN_DISPOSITIONS)
  default_disposition?: ReturnDisposition;

  @IsString()
  @MinLength(2)
  @MaxLength(30)
  reason_code!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4,8}$/)
  approver_pin?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  client_generated_id?: string;
}

export class UpdateReturnSettingsDto {
  @IsOptional()
  @IsBoolean()
  auto_restock?: boolean;

  @IsOptional()
  @IsIn(RETURN_DISPOSITIONS)
  default_disposition?: ReturnDisposition;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(30, { each: true })
  waste_reason_codes?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(30, { each: true })
  none_reason_codes?: string[];

  @IsOptional()
  @IsBoolean()
  block_cash_over_drawer?: boolean;
}

export class ReturnReportQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;
}
