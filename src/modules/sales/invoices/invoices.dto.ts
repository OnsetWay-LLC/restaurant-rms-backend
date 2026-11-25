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
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { PageQueryDto } from '../common/sal-paging';
import {
  ACTIVITY_TYPES,
  COLLECTION_STATUSES,
  INVOICE_STATUSES,
  MAX_DOC_LINES,
  REVENUE_KEYS,
  TAX_CHANNEL_VALUES,
} from '../sales.constants';

/* one document line: a menu item or a free-text service */
export class DocLineDto {
  @IsOptional()
  @IsUUID()
  item_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  description?: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  qty!: number;

  /*
   * Free goods on top of qty: no revenue and no tax (they are not in the
   * tax base); the stock leaves at cost.
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  free_qty?: number;

  /* empty = the special price of the customer, else the item base price */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  unit_price?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  discount_amount?: number;

  /* needed for a free-text line when tax is by item */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  tax_group_code?: string;
}

export class CreateInvoiceDto {
  @IsUUID()
  customer_id!: string;

  @IsUUID()
  branch_id!: string;

  /* must be the branch currency (BR-SAL-11) */
  @IsOptional()
  @IsString()
  @MaxLength(3)
  currency_code?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  invoice_date?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  due_date_override_days?: number;

  @IsOptional()
  @IsIn(TAX_CHANNEL_VALUES)
  tax_channel?: (typeof TAX_CHANNEL_VALUES)[number];

  @IsOptional()
  @IsIn(REVENUE_KEYS)
  revenue_key?: (typeof REVENUE_KEYS)[number];

  @IsOptional()
  @IsUUID()
  tax_exemption_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  po_reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  /* a user holding sal.credit_hold.override can pass the limit with a reason */
  @IsOptional()
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  credit_override_reason?: string;

  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(100)
  client_generated_id?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_DOC_LINES)
  @ValidateNested({ each: true })
  @Type(() => DocLineDto)
  lines!: DocLineDto[];
}

export class UpdateInvoiceDto {
  @IsOptional()
  @IsDateString({ strict: true })
  invoice_date?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  due_date_override_days?: number;

  @IsOptional()
  @IsIn(TAX_CHANNEL_VALUES)
  tax_channel?: (typeof TAX_CHANNEL_VALUES)[number];

  @IsOptional()
  @IsIn(REVENUE_KEYS)
  revenue_key?: (typeof REVENUE_KEYS)[number];

  @IsOptional()
  @IsUUID()
  tax_exemption_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  po_reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsOptional()
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  credit_override_reason?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_DOC_LINES)
  @ValidateNested({ each: true })
  @Type(() => DocLineDto)
  lines?: DocLineDto[];
}

export class ListInvoicesQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(INVOICE_STATUSES)
  status?: (typeof INVOICE_STATUSES)[number];

  @IsOptional()
  @IsIn(COLLECTION_STATUSES)
  collection_status?: (typeof COLLECTION_STATUSES)[number];

  @IsOptional()
  @IsDateString({ strict: true })
  from?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  q?: string;
}

export class OverdueQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  collector_id?: string;

  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

export class WriteOffDto {
  @IsString()
  @MaxLength(500)
  reason!: string;
}

export class VoidDocumentDto {
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;

  /* a different user who holds the matching *_void_approve permission */
  @IsUUID()
  approved_by!: string;
}

export class CollectionActivityDto {
  @IsIn(ACTIVITY_TYPES)
  activity_type!: (typeof ACTIVITY_TYPES)[number];

  @IsOptional()
  @IsDateString({ strict: true })
  promised_pay_date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}
