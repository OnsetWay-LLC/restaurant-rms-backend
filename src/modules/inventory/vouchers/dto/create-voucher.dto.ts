import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import { VoucherLineDto } from './voucher-line.dto';

/*
 * POST /inventory/vouchers — draft. The direction comes from the type.
 */
export class CreateVoucherDto {
  @IsUUID()
  voucher_type_id!: string;

  @IsUUID()
  warehouse_id!: string;

  /*
   * Required for a purchase type, not allowed otherwise.
   */
  @IsOptional()
  @IsUUID()
  supplier_id?: string;

  /*
   * e.g. the supplier invoice number.
   */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  reference_no?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  notes?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => VoucherLineDto)
  lines!: VoucherLineDto[];
}
