import { Transform, Type } from 'class-transformer';

import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

import { BATCH_STATUSES } from '../batch-status';
import type { BatchStatus } from '../batch-status';

/*
 * FR-INV-003 — GET /inventory/batches
 * SRS filters: item_id, status, expiring_within_days.
 */
export class ListBatchesQueryDto {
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
  item_id?: string;

  @IsOptional()
  @IsUUID()
  warehouse_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(BATCH_STATUSES)
  status?: BatchStatus;

  /*
   * Batches expiring within N days (already expired included).
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(3650)
  expiring_within_days?: number;

  /*
   * Depleted batch rows (qty 0) are hidden unless requested.
   */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsBoolean()
  include_depleted?: boolean;
}
