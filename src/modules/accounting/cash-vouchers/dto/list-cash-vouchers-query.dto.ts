import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
} from 'class-validator';

import {
  CASH_VOUCHER_KINDS,
  CASH_VOUCHER_PARTY_TYPES,
} from '../cash-vouchers.types';
import type {
  CashVoucherKind,
  CashVoucherPartyType,
} from '../cash-vouchers.types';

export class ListCashVouchersQueryDto {
  @IsOptional()
  @IsUUID()
  book_branch_id?: string;

  @IsOptional()
  @IsIn(CASH_VOUCHER_KINDS)
  kind?: CashVoucherKind;

  @IsOptional()
  @IsIn(CASH_VOUCHER_PARTY_TYPES)
  party_type?: CashVoucherPartyType;

  @IsOptional()
  @IsUUID()
  party_id?: string;

  @IsOptional()
  @IsIn(['posted', 'voided'])
  status?: 'posted' | 'voided';

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string;

  /* voucher number or reference */
  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
