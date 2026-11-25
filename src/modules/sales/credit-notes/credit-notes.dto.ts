import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { PageQueryDto } from '../common/sal-paging';
import { MAX_DOC_LINES } from '../sales.constants';

export class CreditNoteLineDto {
  @IsUUID()
  invoice_line_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  qty!: number;
}

export class CreateCreditNoteDto {
  @IsUUID()
  invoice_id!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsDateString({ strict: true })
  credit_date?: string;

  /* the goods came back: restock them at cost (good condition only) */
  @IsOptional()
  @IsBoolean()
  goods_returned?: boolean;

  @IsOptional()
  @IsIn(['good', 'damaged'])
  goods_condition?: string;

  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(100)
  client_generated_id?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_DOC_LINES)
  @ValidateNested({ each: true })
  @Type(() => CreditNoteLineDto)
  lines!: CreditNoteLineDto[];
}

export class ApplyCreditNoteDto {
  @IsUUID()
  invoice_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  amount!: number;
}

export class ListCreditNotesQueryDto extends PageQueryDto {
  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsUUID()
  invoice_id?: string;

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
