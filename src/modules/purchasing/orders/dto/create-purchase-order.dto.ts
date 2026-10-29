import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { PurchaseOrderLineDto } from './purchase-order-line.dto';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/*
 * POST /purchasing/purchase-orders — creates a DRAFT.
 */
export class CreatePurchaseOrderDto {
  @IsUUID()
  supplier_id!: string;

  /* the receiving warehouse; its branch is the document's branch */
  @IsUUID()
  warehouse_id!: string;

  @IsOptional()
  @Matches(DATE, { message: 'order_date must be YYYY-MM-DD' })
  order_date?: string;

  @IsOptional()
  @Matches(DATE, { message: 'expected_date must be YYYY-MM-DD' })
  expected_date?: string;

  /* default: the supplier's terms, then the purchasing settings */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(365)
  payment_terms_days?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  supplier_reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(300)
  @ValidateNested({ each: true })
  @Type(() => PurchaseOrderLineDto)
  lines!: PurchaseOrderLineDto[];
}
