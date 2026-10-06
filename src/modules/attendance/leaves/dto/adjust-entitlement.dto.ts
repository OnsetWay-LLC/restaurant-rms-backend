import {
  IsNotEmpty,
  IsNumber,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * PATCH /attendance/leave-entitlements/:id — a new allocated total;
 * the difference is written to the ledger (manual_adjustment).
 */
export class AdjustEntitlementDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(365)
  allocated_days!: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
