import { Type } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { VOUCHER_DIRECTIONS, VOUCHER_STATUSES } from '../vouchers.types';
import type { VoucherDirection, VoucherStatus } from '../vouchers.types';

export class ListVouchersQueryDto {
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

  @IsOptional()
  @IsIn([...VOUCHER_DIRECTIONS])
  direction?: VoucherDirection;

  @IsOptional()
  @IsIn([...VOUCHER_STATUSES])
  status?: VoucherStatus;

  @IsOptional()
  @IsUUID()
  voucher_type_id?: string;

  @IsOptional()
  @IsUUID()
  warehouse_id?: string;

  /*
   * Voucher number or reference.
   */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  date_from?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  date_to?: string;
}
