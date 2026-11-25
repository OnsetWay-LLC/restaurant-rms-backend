import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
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

import { RETURN_DISPOSITIONS } from '../../returns/returns.types';
import type { ReturnDisposition } from '../../returns/returns.types';

export const REFUND_METHODS = [
  'cash',
  'card',
  'wallet',
  'bank_transfer',
  'on_account',
  'credit',
  'loyalty_points',
  'gift_card',
] as const;

export type RefundMethod = (typeof REFUND_METHODS)[number];

export class RefundLineDto {
  @IsUUID()
  line_id!: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(99999)
  quantity!: number;

  /* N4_RET: restock (default) | waste | none for this line's stock */
  @IsOptional()
  @IsIn(RETURN_DISPOSITIONS)
  disposition?: ReturnDisposition;
}

/* a refund is by lines or by one amount, never both */
export class CreateRefundDto {
  /* the terminal that pays the refund out (its open shift and session) */
  @IsUUID()
  terminal_id!: string;

  @IsIn(REFUND_METHODS)
  method!: RefundMethod;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => RefundLineDto)
  lines?: RefundLineDto[];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(99999999)
  amount?: number;

  @IsString()
  @MinLength(2)
  @MaxLength(30)
  reason_code!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  /* card / wallet / bank: the reversal reference */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  /* without pos.refund.create a branch manager's PIN approves it */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4,8}$/)
  approver_pin?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  client_generated_id?: string;

  /* N4_RET: disposition for the lines that do not name one */
  @IsOptional()
  @IsIn(RETURN_DISPOSITIONS)
  default_disposition?: ReturnDisposition;
}

export class ListRefundsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  business_date?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
