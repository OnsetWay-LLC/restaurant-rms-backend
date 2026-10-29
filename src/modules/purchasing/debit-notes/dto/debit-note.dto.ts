import { Type } from 'class-transformer';
import {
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

/*
 * FR-PUR-012 — a manual supplier debit note (a credit from the supplier
 * that is not a goods return: a price correction, a rebate, a damaged
 * goods allowance). Amounts are WITHOUT tax; the tax comes from the tax
 * group. counter_account_id is where the credit goes (a purchases /
 * discount received / expense account).
 */
export class CreateDebitNoteDto {
  @IsUUID()
  supplier_id!: string;

  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsUUID()
  invoice_id?: string;

  @IsDateString({ strict: true })
  note_date!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  subtotal!: number;

  @IsString()
  @MaxLength(40)
  tax_group_code!: string;

  @IsUUID()
  counter_account_id!: string;
}

export class UpdateDebitNoteDto {
  @IsOptional()
  @IsUUID()
  invoice_id?: string | null;

  @IsOptional()
  @IsDateString({ strict: true })
  note_date?: string;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  subtotal?: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  tax_group_code?: string;

  @IsOptional()
  @IsUUID()
  counter_account_id?: string;
}

export class CancelDebitNoteDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class ListDebitNotesQueryDto {
  @IsOptional()
  @IsUUID()
  supplier_id?: string;

  @IsOptional()
  @IsIn(['draft', 'posted', 'cancelled'])
  status?: 'draft' | 'posted' | 'cancelled';

  @IsOptional()
  @IsIn(['return', 'manual'])
  kind?: 'return' | 'manual';

  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;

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
