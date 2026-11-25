import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsIn,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { PageQueryDto } from '../common/sal-paging';
import { DocLineDto } from '../invoices/invoices.dto';
import {
  DOCUMENT_TYPES,
  MAX_DOC_LINES,
  REVENUE_KEYS,
  TAX_CHANNEL_VALUES,
} from '../sales.constants';

export class CreateDocumentDto {
  @IsIn(['quote', 'order'])
  doc_type!: 'quote' | 'order';

  @IsUUID()
  customer_id!: string;

  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsDateString({ strict: true })
  doc_date?: string;

  /* quotes: after this date the quote expires */
  @IsOptional()
  @IsDateString({ strict: true })
  valid_until?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  delivery_date?: string;

  @IsOptional()
  @IsObject()
  delivery_address?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  po_reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsOptional()
  @IsIn(TAX_CHANNEL_VALUES)
  tax_channel?: (typeof TAX_CHANNEL_VALUES)[number];

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_DOC_LINES)
  @ValidateNested({ each: true })
  @Type(() => DocLineDto)
  lines!: DocLineDto[];
}

export class UpdateDocumentDto {
  @IsOptional()
  @IsDateString({ strict: true })
  doc_date?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  valid_until?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  delivery_date?: string;

  @IsOptional()
  @IsObject()
  delivery_address?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  po_reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsOptional()
  @IsIn(TAX_CHANNEL_VALUES)
  tax_channel?: (typeof TAX_CHANNEL_VALUES)[number];

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_DOC_LINES)
  @ValidateNested({ each: true })
  @Type(() => DocLineDto)
  lines?: DocLineDto[];
}

export class SourceLineQtyDto {
  @IsUUID()
  source_line_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  qty!: number;
}

/* partial delivery / partial invoicing: omit "lines" for everything that is left */
export class FromDocumentDto {
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_DOC_LINES)
  @ValidateNested({ each: true })
  @Type(() => SourceLineQtyDto)
  lines?: SourceLineQtyDto[];

  @IsOptional()
  @IsDateString({ strict: true })
  doc_date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class InvoiceFromDocumentDto extends FromDocumentDto {
  @IsOptional()
  @IsIn(REVENUE_KEYS)
  revenue_key?: (typeof REVENUE_KEYS)[number];

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  credit_override_reason?: string;
}

export class CancelDocumentDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class ListDocumentsQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn(DOCUMENT_TYPES)
  doc_type?: (typeof DOCUMENT_TYPES)[number];

  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  status?: string;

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
