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

export class ReturnLineDto {
  /* a line of a POSTED goods receipt of the same supplier */
  @IsUUID()
  receipt_line_id!: string;

  /* in the unit of the receipt line */
  @Matches(/^\d{1,14}(\.\d{1,4})?$/, {
    message: 'qty must be a positive number with at most 4 decimals',
  })
  qty!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

/*
 * POST /purchasing/returns
 */
export class CreateSupplierReturnDto {
  @IsUUID()
  receipt_id!: string;

  /* the supplier invoice this return is about (information) */
  @IsOptional()
  @IsUUID()
  invoice_id?: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'return_date must be YYYY-MM-DD',
  })
  return_date!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => ReturnLineDto)
  lines!: ReturnLineDto[];
}

/*
 * POST /purchasing/returns/from-receipt/:receiptId — pre-fills every
 * returnable line of the receipt (qty = what is still returnable).
 */
export class CreateReturnFromReceiptDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'return_date must be YYYY-MM-DD',
  })
  return_date!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
