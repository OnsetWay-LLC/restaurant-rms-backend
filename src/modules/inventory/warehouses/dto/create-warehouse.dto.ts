import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

import type {
  WarehouseCostingMethod,
  WarehouseType,
} from '../warehouses.types';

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
}
