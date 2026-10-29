import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

import type { StorageKind, WarehouseCostingMethod } from '../warehouses.types';
import { USER_STORAGE_KINDS } from '../warehouses.types';

export class UpdateWarehouseDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(30)
  code?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsIn(['fifo', 'weighted_average'])
  costing_method?: WarehouseCostingMethod;

  /*
   * FR-WHS-001 — general (default) / cold_storage / freezer /
   * kitchen_prep. in_transit and scrap are system-only.
   */
  @IsOptional()
  @IsIn([...USER_STORAGE_KINDS])
  storage_kind?: Exclude<StorageKind, 'in_transit' | 'scrap'>;

  /*
   * Checklist item #1 (2026-10-26) — setup decision: if this
   * warehouse still has stock when it is archived, move it here
   * automatically instead of blocking the archive. Send null to
   * clear it (archiving with stock left is then blocked again).
   */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  relocation_warehouse_id?: string | null;
}
