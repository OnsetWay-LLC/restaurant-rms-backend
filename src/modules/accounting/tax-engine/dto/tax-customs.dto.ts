import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONEY = /^\d{1,14}(\.\d{1,4})?$/;

export class CustomsLineDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  hs_code?: string;

  @IsIn(['standard', 'zero_rated', 'exempt'])
  treatment!: 'standard' | 'zero_rated' | 'exempt';

  @IsOptional()
  @IsString()
  @MaxLength(40)
  tax_group_code?: string;

  /* percent; required for a standard line */
  @IsOptional()
  @Matches(/^\d{1,3}(\.\d{1,4})?$/, {
    message: 'tax_rate must be a percent with up to 4 decimals',
  })
  tax_rate?: string;

  /* the taxable value at customs, in the book currency */
  @Matches(MONEY, {
    message: 'value must be a positive number with up to 4 decimals',
  })
  value!: string;

  @IsOptional()
  @Matches(MONEY, {
    message: 'duty_amount must be a positive number with up to 4 decimals',
  })
  duty_amount?: string;

  /* the tax stated on the declaration; empty: value × tax_rate */
  @IsOptional()
  @Matches(MONEY, {
    message: 'tax_amount must be a positive number with up to 4 decimals',
  })
  tax_amount?: string;

  @IsOptional()
  @IsUUID()
  special_group_id?: string;

  @IsOptional()
  @Matches(MONEY, {
    message:
      'special_tax_amount must be a positive number with up to 4 decimals',
  })
  special_tax_amount?: string;

  @IsOptional()
  @IsIn(['inventory', 'asset', 'expense'])
  target?: 'inventory' | 'asset' | 'expense';
}

export class CustomsDeclarationDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  declaration_no!: string;

  @IsOptional()
  @IsIn(['import', 'imported_service', 'export'])
  declaration_type?: 'import' | 'imported_service' | 'export';

  @Matches(DATE, { message: 'declaration_date must be YYYY-MM-DD' })
  declaration_date!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  customs_center?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  supplier_name?: string;

  @IsOptional()
  @Matches(/^[A-Z]{2}$/)
  supplier_country?: string;

  @IsOptional()
  @Matches(/^[A-Z]{3}$/)
  currency_code?: string;

  @IsOptional()
  @Matches(MONEY)
  foreign_amount?: string;

  @IsOptional()
  @Matches(/^\d{1,10}(\.\d{1,8})?$/)
  exchange_rate?: string;

  /* the tax payment of the whole declaration is deferred by a customs decision (imports only) */
  @IsOptional()
  @IsBoolean()
  tax_deferred?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  deferral_decision_ref?: string;

  @IsOptional()
  @Matches(DATE, { message: 'deferred_until must be YYYY-MM-DD' })
  deferred_until?: string;

  @IsOptional()
  @IsUUID()
  pur_invoice_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => CustomsLineDto)
  lines!: CustomsLineDto[];
}

export class ListCustomsQueryDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @Matches(DATE)
  from?: string;

  @IsOptional()
  @Matches(DATE)
  to?: string;

  @IsOptional()
  @IsIn(['draft', 'posted', 'void'])
  status?: 'draft' | 'posted' | 'void';

  @IsOptional()
  @IsIn(['import', 'imported_service', 'export'])
  declaration_type?: 'import' | 'imported_service' | 'export';

  @IsOptional()
  @IsString()
  @MaxLength(60)
  q?: string;
}

export class VoidDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}

/* tax adjustments (boxes 12 / 13 of the sales tax return, 10 / 11 of the special tax return) */
export class TaxAdjustmentDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsString()
  @Matches(/^[A-Z][A-Z0-9_]{1,39}$/)
  template_code!: string;

  @IsIn(['in_favour_registrant', 'in_favour_department'])
  direction!: 'in_favour_registrant' | 'in_favour_department';

  @Matches(DATE, { message: 'adjustment_date must be YYYY-MM-DD' })
  adjustment_date!: string;

  @Matches(/^\d{1,14}(\.\d{1,4})?$/, {
    message: 'amount must be a positive number with up to 4 decimals',
  })
  amount!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;
}

export class ListAdjustmentsQueryDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @Matches(/^[A-Z][A-Z0-9_]{1,39}$/)
  template_code?: string;

  @IsOptional()
  @Matches(DATE)
  from?: string;

  @IsOptional()
  @Matches(DATE)
  to?: string;
}
