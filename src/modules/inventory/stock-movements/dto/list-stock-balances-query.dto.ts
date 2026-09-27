import { Type } from 'class-transformer';

import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

/*
 * FR-INV-002 — GET /inventory/balances (filtered by item / branch).
 * warehouse_id follows the approved warehouse adaptation.
 */
export class ListStockBalancesQueryDto {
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
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  warehouse_id?: string;
}
