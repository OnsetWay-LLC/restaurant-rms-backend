import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/* B18 */
export class AddCallNoteDto {
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  text!: string;
}

/* D1 */
export class CreateEqualSharesDto {
  @IsInt()
  @Min(2)
  @Max(50)
  parts!: number;
}

/* E5 */
export class DueChequesQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  /* due within this many days (default 7) */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(365)
  days?: number;

  /* true = only the overdue ones */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' || value === true
      ? true
      : value === 'false' || value === false
        ? false
        : value,
  )
  @IsBoolean()
  overdue?: boolean;
}

/* E6 */
export class ChequeReportQueryDto {
  @IsIn(['status', 'due_date', 'customer', 'branch'])
  group!: 'status' | 'due_date' | 'customer' | 'branch';

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @Matches(DATE)
  from?: string;

  @IsOptional()
  @IsString()
  @Matches(DATE)
  to?: string;
}

export class BouncedChequesQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

/* B19 */
export class KitchenArchiveQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsString()
  @Matches(DATE)
  from?: string;

  @IsOptional()
  @IsString()
  @Matches(DATE)
  to?: string;

  @IsOptional()
  @IsUUID()
  order_id?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}

/* B14 */
export class RiskQueryDto {
  @IsUUID()
  branch_id!: string;
}
