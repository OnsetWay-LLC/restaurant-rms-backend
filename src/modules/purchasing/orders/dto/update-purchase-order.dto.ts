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
 * PATCH /purchasing/purchase-orders/:id — draft only. `lines`, when
 * sent, replaces all the lines. expected_date / notes /
 * supplier_reference accept null to clear.
 */
export class UpdatePurchaseOrderDto {
  @IsOptional()
  @IsUUID()
  supplier_id?: string;

  @IsOptional()
  @IsUUID()
  warehouse_id?: string;

  @IsOptional()
  @Matches(DATE, { message: 'order_date must be YYYY-MM-DD' })
  order_date?: string;

  @IsOptional()
  @Matches(DATE, { message: 'expected_date must be YYYY-MM-DD' })
  expected_date?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(365)
  payment_terms_days?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  supplier_reference?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(300)
  @ValidateNested({ each: true })
  @Type(() => PurchaseOrderLineDto)
  lines?: PurchaseOrderLineDto[];
}
