import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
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

/* FR-POS-012: move the order to another table and / or another waiter */
export class TransferOrderDto {
  /* a table id, or null to take the order off its table */
  @IsOptional()
  @IsUUID()
  table_id?: string | null;

  @IsOptional()
  @IsUUID()
  responsible_user_id?: string;
}

/* FR-POS-046: move lines to another open order of the same branch */
export class MoveLinesDto {
  @IsUUID()
  target_order_id!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @IsUUID('all', { each: true })
  line_ids!: string[];
}

/* D3: merge another open order of the same branch into this one */
export class MergeOrdersDto {
  @IsUUID()
  source_order_id!: string;
}

export class SplitLineDto {
  @IsUUID()
  line_id!: string;

  /* default: the whole remaining quantity of the line */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(99999)
  quantity?: number;
}

export class SplitPartDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  label?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => SplitLineDto)
  lines!: SplitLineDto[];
}

/* D1: split by items — every part becomes its own order with its own invoice */
export class SplitOrderDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => SplitPartDto)
  parts!: SplitPartDto[];
}

/* D1: split evenly — returns the share of each guest */
export class SplitEqualQueryDto {
  @Type(() => Number)
  @IsInt()
  @Min(2)
  @Max(50)
  parts!: number;
}

export class ReversePaymentDto {
  @IsUUID()
  terminal_id!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;

  /* without pos.payment.reverse a manager PIN (or remote code) approves it */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4,8}$/)
  approver_pin?: string;
}

export class MergeTablesDto {
  @IsUUID()
  primary_table_id!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @IsUUID('all', { each: true })
  table_ids!: string[];
}

export class TipsQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date_from?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date_to?: string;

  @IsOptional()
  @IsUUID()
  user_id?: string;
}

export class NoSaleDto {
  @IsUUID()
  terminal_id!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(200)
  reason!: string;
}

export class ReprintDto {
  @IsOptional()
  @IsUUID()
  terminal_id?: string;
}
