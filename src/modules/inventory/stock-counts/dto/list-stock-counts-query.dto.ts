import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

import { COUNT_STATUSES, COUNT_TYPES } from '../stock-counts.types';
import type { CountStatus, CountType } from '../stock-counts.types';

export class ListStockCountsQueryDto {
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
  @IsUUID()
  warehouse_id?: string;

  @IsOptional()
  @IsIn([...COUNT_STATUSES])
  status?: CountStatus;

  @IsOptional()
  @IsIn([...COUNT_TYPES])
  count_type?: CountType;
}
