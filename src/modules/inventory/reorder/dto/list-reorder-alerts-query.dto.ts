import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

import { ALERT_STATUSES } from '../reorder.types';
import type { ReorderAlertStatus } from '../reorder.types';

export class ListReorderAlertsQueryDto {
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
   * Default: open.
   */
  @IsOptional()
  @IsIn([...ALERT_STATUSES])
  status?: ReorderAlertStatus;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  item_id?: string;
}
