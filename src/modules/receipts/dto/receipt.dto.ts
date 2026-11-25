import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

function toBool(value: unknown): unknown {
  if (value === 'true' || value === '1' || value === true) return true;
  if (value === 'false' || value === '0' || value === false) return false;

  return value;
}

/*
 * GET /receipts/... query. paper: 72mm (default of the settings) or a4;
 * format: html (default) | pdf | json (the model, for a screen that draws
 * the receipt itself). preview=true prints nothing to the log and never
 * marks a copy (what a screen shows before the cashier presses print).
 */
export class ReceiptQueryDto {
  @IsOptional()
  @IsIn(['72mm', 'a4'])
  paper?: '72mm' | 'a4';

  @IsOptional()
  @IsIn(['ar', 'en'])
  lang?: 'ar' | 'en';

  @IsOptional()
  @IsIn(['html', 'pdf', 'json'])
  format?: 'html' | 'pdf' | 'json';

  @IsOptional()
  @Transform(({ value }) => toBool(value))
  @IsBoolean()
  autoprint?: boolean;

  @IsOptional()
  @Transform(({ value }) => toBool(value))
  @IsBoolean()
  preview?: boolean;

  @IsOptional()
  @Transform(({ value }) => toBool(value))
  @IsBoolean()
  download?: boolean;
}

export class UpdateReceiptSettingsDto {
  @IsOptional()
  @IsIn(['72mm', 'a4'])
  default_paper?: '72mm' | 'a4';

  @IsOptional()
  @IsBoolean()
  show_qr?: boolean;

  @IsOptional()
  @IsBoolean()
  show_cashier?: boolean;

  @IsOptional()
  @IsBoolean()
  show_printed_at?: boolean;

  @IsOptional()
  @IsBoolean()
  show_tax_number?: boolean;

  @IsOptional()
  @IsBoolean()
  show_branch_name?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  thanks_text_ar?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  thanks_text_en?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  footer_note?: string | null;
}
