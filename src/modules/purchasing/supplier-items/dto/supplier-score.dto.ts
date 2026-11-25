import { Type } from 'class-transformer';
import {
  IsDateString,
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

/* GET /purchasing/supplier-scores */
export class ListSupplierScoresQueryDto {
  @IsOptional()
  @IsUUID()
  supplier_id?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  period_to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}

/* POST /purchasing/supplier-scores/recalculate (default: last month) */
export class RecalculateSupplierScoresDto {
  @IsOptional()
  @IsDateString({ strict: true })
  from?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  to?: string;
}

/* POST /purchasing/supplier-scores/:id/override — BR-PUR-15 */
export class OverrideSupplierScoreDto {
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(100)
  score!: number;

  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;
}

/* GET /purchasing/supplier-items/expiring */
export class ExpiringAgreementsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  days?: number;
}
