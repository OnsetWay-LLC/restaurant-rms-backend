import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { TAX_CHANNELS } from '../tax.types';
import type { TaxChannel } from '../tax.types';

/*
 * One order line. item_id (menu item) or combo_id; tax_group_code
 * only to force a group (open item, custom line).
 */
export class ComputeLineDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  line_no?: number;

  @IsOptional()
  @IsUUID()
  item_id?: string;

  @IsOptional()
  @IsUUID()
  combo_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  tax_group_code?: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  quantity!: number;

  /*
   * The menu price of one unit (with tax when prices include tax).
   */
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  unit_price!: number;

  /*
   * Approved discount of the whole line (FR-TAX-015: tax is on the
   * price after discount).
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  discount_amount?: number;
}

export class ComputeTaxDto {
  @IsUUID()
  branch_id!: string;

  @IsIn(TAX_CHANNELS)
  channel!: TaxChannel;

  /*
   * When the sale happened; default now. The rates of that day (branch
   * time) are used.
   */
  @IsOptional()
  @IsDateString()
  transaction_at?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ComputeLineDto)
  lines!: ComputeLineDto[];

  /*
   * Outside every tax base (decision 12).
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  tip_amount?: number;

  /*
   * T-3: an approved invoice exemption (POST /tax/exemptions). The
   * sales tax of every line becomes 0; a real invoice (not a preview,
   * with source_document_id) uses it up.
   */
  @IsOptional()
  @IsUUID()
  exemption_id?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[a-z0-9_]{1,40}$/)
  source_document_type?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  source_document_id?: string;
}

export class CalculationLogQueryDto {
  @IsDateString({ strict: true })
  date_from!: string;

  @IsDateString({ strict: true })
  date_to!: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  source_document_type?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  source_document_id?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
