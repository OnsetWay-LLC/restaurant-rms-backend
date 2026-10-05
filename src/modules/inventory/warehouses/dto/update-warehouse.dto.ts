import {
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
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
}
