import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

import { VoucherLineDto } from './voucher-line.dto';

/*
 * PATCH /inventory/vouchers/:id — draft only. lines replaces ALL lines.
 * null clears supplier_id / reference_no / notes.
 */
export class UpdateVoucherDto {
  @IsOptional()
  @IsUUID()
  voucher_type_id?: string;

  @IsOptional()
  @IsUUID()
  warehouse_id?: string;

  @IsOptional()
  @ValidateIf((dto: UpdateVoucherDto) => dto.supplier_id !== null)
  @IsUUID()
  supplier_id?: string | null;

  @IsOptional()
  @ValidateIf((dto: UpdateVoucherDto) => dto.reference_no !== null)
  @IsString()
  @MaxLength(100)
  reference_no?: string | null;

  @IsOptional()
  @ValidateIf((dto: UpdateVoucherDto) => dto.notes !== null)
  @IsString()
  @MaxLength(500)
  notes?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => VoucherLineDto)
  lines?: VoucherLineDto[];
}
