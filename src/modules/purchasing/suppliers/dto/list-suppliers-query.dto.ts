import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { SUPPLIER_STATUSES } from '../suppliers.types';
import type { SupplierListStatus } from '../suppliers.types';

export class ListSuppliersQueryDto {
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

  /*
   * code, name, phone or tax number.
   */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsIn([...SUPPLIER_STATUSES, 'archived', 'all'])
  status?: SupplierListStatus;
}
