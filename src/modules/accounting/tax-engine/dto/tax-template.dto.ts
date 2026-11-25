import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CODE = /^[A-Z][A-Z0-9_]{1,39}$/;
const COUNTRY = /^[A-Z]{2}$/;
const KINDS = ['vat', 'gst', 'sales_tax', 'special', 'withholding', 'other'];
const STATUSES = ['draft', 'active', 'archived'];

/* one box of a template; the cell specs are checked in depth by the template validator (422 TEMPLATE_INVALID with the list of issues) */
export class TemplateBoxDto {
  @IsString()
  @Matches(/^[A-Za-z0-9._-]{1,12}$/)
  key!: string;

  @IsIn(['sales', 'purchases', 'totals', 'adjustments'])
  section!: 'sales' | 'purchases' | 'totals' | 'adjustments';

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100000)
  sort_order?: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(400)
  label_ar!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(400)
  label_en!: string;

  @IsOptional()
  @IsBoolean()
  memo?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(12)
  official_no?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  official_ref?: string | null;

  @IsOptional()
  @IsIn(['official_text', 'sample_return', 'user'])
  verification?: 'official_text' | 'sample_return' | 'user';

  @IsOptional()
  @IsObject()
  value?: Record<string, unknown> | null;

  @IsOptional()
  @IsObject()
  tax?: Record<string, unknown> | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  manual_group?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  help_ar?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  help_en?: string | null;
}

export class TemplateCheckDto {
  @IsString()
  @Matches(/^[A-Z][A-Z0-9_]{1,59}$/)
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  expr!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(400)
  message_ar!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(400)
  message_en!: string;

  @IsBoolean()
  blocking!: boolean;
}

export class TemplateBodyDto {
  @IsOptional()
  @IsString()
  @Matches(CODE)
  regime_code?: string | null;

  @IsString()
  @Matches(COUNTRY)
  country_code!: string;

  @IsIn(KINDS)
  tax_kind!: 'vat' | 'gst' | 'sales_tax' | 'special' | 'withholding' | 'other';

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name_ar!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name_en!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  official_form_code?: string | null;

  @IsOptional()
  @IsInt()
  @IsIn([1, 2, 3, 4, 6, 12])
  period_months?: number | null;

  @IsObject()
  due_date_rule!: Record<string, unknown>;

  @IsOptional()
  @IsObject()
  penalty_rule?: Record<string, unknown> | null;

  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  net_payable_expr!: string;

  @IsOptional()
  @IsString()
  @MaxLength(12)
  carry_box?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => TemplateCheckDto)
  checks?: TemplateCheckDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  sources?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string | null;

  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => TemplateBoxDto)
  boxes!: TemplateBoxDto[];
}

/* POST /accounting/tax-templates */
export class CreateTemplateDto extends TemplateBodyDto {
  @IsString()
  @Matches(CODE)
  code!: string;
}

/* POST /accounting/tax-templates/:id/actions/clone */
export class CloneTemplateDto {
  /* empty: a new draft VERSION of the same code; given: a new template (another country / form) */
  @IsOptional()
  @IsString()
  @Matches(CODE)
  new_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_en?: string;

  @IsOptional()
  @IsString()
  @Matches(COUNTRY)
  country_code?: string;
}

export class ListTemplatesQueryDto {
  @IsOptional()
  @IsIn(STATUSES)
  status?: 'draft' | 'active' | 'archived';

  @IsOptional()
  @IsString()
  @Matches(COUNTRY)
  country_code?: string;

  @IsOptional()
  @IsString()
  @Matches(CODE)
  code?: string;
}

/* POST /accounting/tax-templates/:id/actions/preview — the template on real data of a period, or on facts given in the body */
export class PreviewTemplateDto {
  @Matches(DATE, { message: 'from must be YYYY-MM-DD' })
  from!: string;

  @Matches(DATE, { message: 'to must be YYYY-MM-DD' })
  to!: string;

  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsObject()
  manual_inputs?: Record<string, { value?: string; tax?: string }>;

  /* test the formulas on invented facts instead of the books (nothing is read from the database) */
  @IsOptional()
  @IsObject()
  sample_facts?: Record<string, unknown>;
}

export class AssignTemplateDto {
  @IsString()
  @Matches(CODE)
  template_code!: string;

  @IsOptional()
  @IsString()
  @Matches(COUNTRY)
  country_code?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @Matches(DATE, { message: 'effective_from must be YYYY-MM-DD' })
  effective_from!: string;

  @IsOptional()
  @Matches(DATE, { message: 'effective_to must be YYYY-MM-DD' })
  effective_to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class AvailableTemplatesQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @Matches(DATE, { message: 'on must be YYYY-MM-DD' })
  on?: string;
}

/* regimes */
export class RegimeDto {
  @IsString()
  @Matches(CODE)
  code!: string;

  @IsString()
  @Matches(COUNTRY)
  country_code!: string;

  @IsIn(KINDS)
  tax_kind!: 'vat' | 'gst' | 'sales_tax' | 'special' | 'withholding' | 'other';

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name_ar!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name_en!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  tax_name_ar!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  tax_name_en!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  authority_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  authority_en?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string;
}

export class UpdateRegimeDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name_en?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  tax_name_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  tax_name_en?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  authority_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  authority_en?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class RegimeRateDto {
  @IsString()
  @Matches(/^[A-Z0-9_]{1,40}$/)
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name_ar!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name_en!: string;

  @IsIn(['standard', 'reduced', 'zero_rated', 'exempt', 'special'])
  treatment!: 'standard' | 'reduced' | 'zero_rated' | 'exempt' | 'special';

  /* percent, up to 4 decimals */
  @Matches(/^\d{1,3}(\.\d{1,4})?$/, {
    message: 'rate_value must be a percent with up to 4 decimals',
  })
  rate_value!: string;

  @Matches(DATE, { message: 'effective_from must be YYYY-MM-DD' })
  effective_from!: string;

  @IsOptional()
  @Matches(DATE, { message: 'effective_to must be YYYY-MM-DD' })
  effective_to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  source?: string;
}

export class ListRegimesQueryDto {
  @IsOptional()
  @IsString()
  @Matches(COUNTRY)
  country_code?: string;

  @IsOptional()
  @IsIn(KINDS)
  tax_kind?: string;
}
