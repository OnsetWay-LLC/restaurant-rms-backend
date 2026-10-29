import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class UnlinkedReturnLineDto {
  @IsUUID()
  item_id!: string;

  @IsUUID()
  uom_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  qty!: number;

  /* the price the supplier is credited per unit, WITHOUT tax */
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  unit_cost!: number;

  @IsString()
  @MaxLength(40)
  tax_group_code!: string;

  /* take the stock out of this batch */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  batch_no?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

/*
 * FR-PUR-012 / BR-PUR-07 — POST /purchasing/returns/unlinked
 * A return that is not linked to a goods receipt (the original receipt
 * is unknown). A reason is required and a manager approves it (setting
 * unlinked_return_requires_approval).
 */
export class CreateUnlinkedReturnDto {
  @IsUUID()
  supplier_id!: string;

  @IsUUID()
  warehouse_id!: string;

  @IsOptional()
  @IsUUID()
  invoice_id?: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'return_date must be YYYY-MM-DD' })
  return_date!: string;

  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  reason_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => UnlinkedReturnLineDto)
  lines!: UnlinkedReturnLineDto[];
}

export class UpdateUnlinkedReturnDto {
  @IsOptional()
  @IsUUID()
  invoice_id?: string | null;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'return_date must be YYYY-MM-DD' })
  return_date?: string;

  @IsOptional()
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  reason_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => UnlinkedReturnLineDto)
  lines?: UnlinkedReturnLineDto[];
}

export class ReturnDecisionDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class RejectReturnDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  note!: string;
}
