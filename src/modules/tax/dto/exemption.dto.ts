import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

/*
 * Optional, but null is rejected (400) instead of reaching the database
 * (a NOT NULL column or a .length on null gave a 500).
 */
const NotNullIfSent = () =>
  ValidateIf((_object: unknown, value: unknown) => value !== undefined);

const upper = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim().toUpperCase() : value;

export class CreateExemptionReasonDto {
  @Transform(upper)
  @IsString()
  @Matches(/^[A-Z0-9_]{1,40}$/)
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name!: string;

  @IsOptional()
  @IsBoolean()
  requires_certificate?: boolean;

  @IsOptional()
  @IsBoolean()
  requires_attachment?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;
}

export class UpdateExemptionReasonDto {
  @NotNullIfSent()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @NotNullIfSent()
  @IsBoolean()
  requires_certificate?: boolean;

  @NotNullIfSent()
  @IsBoolean()
  requires_attachment?: boolean;

  @NotNullIfSent()
  @IsBoolean()
  is_active?: boolean;

  @NotNullIfSent()
  @IsInt()
  @Min(0)
  sort_order?: number;
}

export class CreateExemptionDto {
  @IsUUID()
  branch_id!: string;

  @Transform(upper)
  @IsString()
  @Matches(/^[A-Z0-9_]{1,40}$/)
  reason_code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  entity_name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  certificate_no?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  /*
   * The sales tax of the invoice from the preview (POST /tax/compute);
   * the invoice cannot exempt more.
   */
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  tax_amount!: number;
}

export class DecideExemptionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}

export class ListExemptionsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['pending_approval', 'approved', 'rejected', 'used', 'cancelled'])
  status?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  date_from?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  date_to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
