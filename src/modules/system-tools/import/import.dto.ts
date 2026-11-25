import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

/* multipart text fields next to the `file` part */
export class ImportOptionsDto {
  /* XLSX only: sheet name (default: the first sheet) */
  @IsOptional()
  @IsString()
  @MaxLength(31)
  sheet?: string;

  /* commit only: create the valid rows even when other rows have errors */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  skip_invalid?: boolean;
}

export class TemplateQueryDto {
  @IsOptional()
  @IsIn(['xlsx', 'csv'])
  format?: 'xlsx' | 'csv';
}
