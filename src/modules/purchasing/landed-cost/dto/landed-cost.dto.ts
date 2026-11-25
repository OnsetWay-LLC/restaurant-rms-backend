import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export const LANDED_COST_TYPES = [
  'freight',
  'customs',
  'insurance',
  'handling',
  'other',
] as const;

/*
 * FR-PUR-013 — POST /purchasing/landed-costs
 * A cost of bringing the goods in (freight, customs, …) spread over the
 * lines of one or more POSTED receipts of the branch, by value or by
 * quantity. counter_account_id is the account the cost was booked to
 * when its bill was entered (a freight-in / clearing account): posting
 * moves it from there into the stock value, so the bill itself (and its
 * VAT) is NOT entered twice.
 */
export class CreateLandedCostDto {
  @IsUUID()
  branch_id!: string;

  @IsArray()
  @ArrayMinSize(1)
  @IsUUID('all', { each: true })
  receipt_ids!: string[];

  @IsIn(LANDED_COST_TYPES)
  cost_type!: (typeof LANDED_COST_TYPES)[number];

  @IsString()
  @MinLength(3)
  @MaxLength(300)
  description!: string;

  @IsDateString({ strict: true })
  cost_date!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  /* the carrier / customs agent (information) */
  @IsOptional()
  @IsUUID()
  supplier_id?: string;

  /* the supplier bill that carried this cost (information) */
  @IsOptional()
  @IsUUID()
  invoice_id?: string;

  @IsUUID()
  counter_account_id!: string;

  @IsIn(['value', 'qty', 'weight'])
  allocation_method!: 'value' | 'qty' | 'weight';

  /* WITHOUT tax */
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  amount!: number;
}

export class UpdateLandedCostDto {
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsUUID('all', { each: true })
  receipt_ids?: string[];

  @IsOptional()
  @IsIn(LANDED_COST_TYPES)
  cost_type?: (typeof LANDED_COST_TYPES)[number];

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  description?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  cost_date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  @IsOptional()
  @IsUUID()
  counter_account_id?: string;

  @IsOptional()
  @IsIn(['value', 'qty', 'weight'])
  allocation_method?: 'value' | 'qty' | 'weight';

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  amount?: number;
}

export class ReverseLandedCostDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class ListLandedCostsQueryDto {
  @IsOptional()
  @IsIn(['draft', 'posted', 'reversed'])
  status?: 'draft' | 'posted' | 'reversed';

  @IsOptional()
  @IsUUID()
  receipt_id?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
