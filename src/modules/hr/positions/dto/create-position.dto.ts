import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * FR-HRM-004 — POST /hr/positions
 * SRS body: title_ar, department_id, reports_to_position_id.
 * Project decision: a single `title` column (no *_ar / *_en).
 */
export class CreatePositionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  title!: string;

  @IsOptional()
  @IsUUID()
  department_id?: string;

  @IsOptional()
  @IsUUID()
  reports_to_position_id?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  grade_level?: number;
}
