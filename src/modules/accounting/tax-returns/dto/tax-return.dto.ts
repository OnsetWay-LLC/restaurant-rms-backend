import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export class TaxReturnQueryDto {
  /* the code of a return template: JO_GST, JO_SPECIAL, GENERIC_VAT or one the owner created */
  @Matches(/^[A-Z][A-Z0-9_]{1,39}$/, {
    message: 'form must be a template code',
  })
  form!: string;

  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @Matches(DATE, { message: 'from must be YYYY-MM-DD' })
  from!: string;

  @Matches(DATE, { message: 'to must be YYYY-MM-DD' })
  to!: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

/* PUT /accounting/tax-returns/draft */
export class SaveTaxReturnDraftDto extends TaxReturnQueryDto {
  /* { "7": { "value": "0" }, "3.16": { "value": "0", "tax": "0" } } */
  @IsObject()
  manual_inputs!: Record<string, { value?: string; tax?: string }>;
}

/* GET /accounting/tax-input-reviews/pending */
export class TaxInputPendingQueryDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @Matches(DATE, { message: 'from must be YYYY-MM-DD' })
  from!: string;

  @Matches(DATE, { message: 'to must be YYYY-MM-DD' })
  to!: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

export class ListTaxReturnsQueryDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @Matches(/^[A-Z][A-Z0-9_]{1,39}$/, {
    message: 'form_code must be a template code',
  })
  form_code?: string;

  @IsOptional()
  @IsIn(['draft', 'approved', 'superseded'])
  status?: string;
}

export class RecordFilingDto {
  /* the acknowledgement number the portal gave when the accountant filed it */
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  reference!: string;
}

export class InputReviewItemDto {
  @IsIn(['invoice', 'supplier_return', 'customs_declaration'])
  document_type!: 'invoice' | 'supplier_return' | 'customs_declaration';

  @IsUUID()
  document_id!: string;

  @IsIn(['eligible', 'not_eligible'])
  status!: 'eligible' | 'not_eligible';

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

/* PUT /accounting/tax-input-reviews */
export class SetInputReviewsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => InputReviewItemDto)
  items!: InputReviewItemDto[];
}

/* GET /accounting/tax-returns/:id/export */
export class ExportTaxReturnQueryDto {
  @IsOptional()
  @IsIn(['csv'])
  format?: 'csv';
}
