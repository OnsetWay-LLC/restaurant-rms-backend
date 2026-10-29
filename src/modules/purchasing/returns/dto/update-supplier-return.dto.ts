import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { ReturnLineDto } from './create-supplier-return.dto';

/*
 * PATCH /purchasing/returns/:id — draft only; `lines` replaces them.
 */
export class UpdateSupplierReturnDto {
  @IsOptional()
  @IsUUID()
  invoice_id?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'return_date must be YYYY-MM-DD',
  })
  return_date?: string;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => ReturnLineDto)
  lines?: ReturnLineDto[];
}

export class CancelSupplierReturnDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}
