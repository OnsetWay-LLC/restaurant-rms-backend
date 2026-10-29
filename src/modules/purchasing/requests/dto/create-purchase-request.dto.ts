import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import { PurchaseRequestLineDto } from './purchase-request-line.dto';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/*
 * POST /purchasing/purchase-requests — a DRAFT. Send warehouse_id (the
 * branch follows the warehouse) or branch_id.
 */
export class CreatePurchaseRequestDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  warehouse_id?: string;

  @IsOptional()
  @Matches(DATE, { message: 'needed_by must be YYYY-MM-DD' })
  needed_by?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(300)
  @ValidateNested({ each: true })
  @Type(() => PurchaseRequestLineDto)
  lines!: PurchaseRequestLineDto[];
}
