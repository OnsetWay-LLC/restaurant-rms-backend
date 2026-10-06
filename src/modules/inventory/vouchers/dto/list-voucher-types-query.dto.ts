import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional } from 'class-validator';

import { VOUCHER_DIRECTIONS } from '../vouchers.types';
import type { VoucherDirection } from '../vouchers.types';

const toBoolean = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

export class ListVoucherTypesQueryDto {
  @IsOptional()
  @IsIn([...VOUCHER_DIRECTIONS])
  direction?: VoucherDirection;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  include_inactive?: boolean;
}
