import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEmail,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * FR-PUR-002 — POST /purchasing/suppliers/:supplierId/items
 * The supplier's agreed price for one item in one unit (WITHOUT tax).
 */
export class CreateSupplierItemDto {
  @IsUUID()
  item_id!: string;

  @IsUUID()
  uom_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  supplier_item_code?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  agreed_price?: number;

  @IsOptional()
  @IsString()
  @Length(3, 3)
  currency_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  tax_group_code?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  min_order_qty?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  lead_time_days?: number;

  @IsOptional()
  @IsBoolean()
  is_preferred?: boolean;

  @IsOptional()
  @IsDateString()
  valid_from?: string;

  @IsOptional()
  @IsDateString()
  valid_to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class UpdateSupplierItemDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  supplier_item_code?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  agreed_price?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  tax_group_code?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  min_order_qty?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  lead_time_days?: number | null;

  @IsOptional()
  @IsBoolean()
  is_preferred?: boolean;

  @IsOptional()
  @IsDateString()
  valid_from?: string | null;

  @IsOptional()
  @IsDateString()
  valid_to?: string | null;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string | null;
}

export class CreateSupplierContactDto {
  /* B30: a blank name (empty or only spaces) is rejected */
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  job_title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(200)
  email?: string;

  @IsOptional()
  @IsBoolean()
  is_primary?: boolean;
}

export class PriceLookupQueryDto {
  @IsUUID()
  supplier_id!: string;

  @IsUUID()
  item_id!: string;

  @IsUUID()
  uom_id!: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  qty?: number;

  @IsOptional()
  @IsDateString()
  date?: string;
}
