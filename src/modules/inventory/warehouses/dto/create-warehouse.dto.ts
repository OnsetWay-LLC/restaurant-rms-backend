import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

import type {
  StorageKind,
  WarehouseCostingMethod,
  WarehouseType,
} from '../warehouses.types';
import { USER_STORAGE_KINDS } from '../warehouses.types';

export class CreateWarehouseDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(30)
  code!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(150)
  name!: string;

  @IsIn(['parent', 'child'])
  warehouse_type!: WarehouseType;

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
   * automatically instead of blocking the archive.
   */
  @IsOptional()
  @IsUUID()
  relocation_warehouse_id?: string;
}
