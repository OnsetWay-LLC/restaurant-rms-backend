import { Type } from 'class-transformer';
import {
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * FR-ADV-008 — cash repayment; account_id: the cash box / bank account
 * that received it.
 */
export class RecordRepaymentDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(10000000)
  amount!: number;

  @IsUUID()
  account_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;
}
