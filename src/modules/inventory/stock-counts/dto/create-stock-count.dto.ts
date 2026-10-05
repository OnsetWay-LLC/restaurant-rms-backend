import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

import { COUNT_TYPES } from '../stock-counts.types';
import type { CountType } from '../stock-counts.types';

/*
 * FR-INV-007 — POST /inventory/stock-counts.
 * full → the whole warehouse (freezes it). spot → one shelf and/or
 * some items (no freeze).
 */
export class CreateStockCountDto {
  @IsUUID()
  warehouse_id!: string;

  @IsIn([...COUNT_TYPES])
  count_type!: CountType;

  @IsOptional()
  @IsUUID()
  location_id?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  item_ids?: string[];

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  notes?: string;
}
