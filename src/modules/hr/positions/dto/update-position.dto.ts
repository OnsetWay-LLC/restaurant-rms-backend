import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * FR-HRM-004 — PATCH /hr/positions/:id (partial).
 * department_id, reports_to_position_id and grade_level may be sent as
 * null to clear them. active = false is refused while the position is
 * still used (BR-HRM-05: the hierarchy stays a tree without cycles).
 */
export class UpdatePositionDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  title?: string;

  @IsOptional()
  @IsUUID()
  department_id?: string | null;

  @IsOptional()
  @IsUUID()
  reports_to_position_id?: string | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  grade_level?: number | null;

  @IsOptional()
  @IsBoolean()
  active?: boolean;
}
