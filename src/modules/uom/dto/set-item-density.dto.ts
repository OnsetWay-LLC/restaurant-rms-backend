import { IsIn, IsNumber, IsOptional, IsUUID } from 'class-validator';

import { Type } from 'class-transformer';

export class SetItemDensityDto {
  @Type(() => Number)
  @IsNumber({
    allowNaN: false,
    allowInfinity: false,
  })
  density_value!: number;

  @IsUUID()
  mass_unit_id!: string;

  @IsUUID()
  volume_unit_id!: string;

  @IsOptional()
  @IsIn(['manual', 'lab_measured', 'supplier_provided'])
  source?: 'manual' | 'lab_measured' | 'supplier_provided';
}
