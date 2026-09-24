import { IsNumber, IsUUID } from 'class-validator';

import { Type } from 'class-transformer';

export class ConvertUomDto {
  @IsUUID()
  item_id!: string;

  @IsUUID()
  from_unit_id!: string;

  @IsUUID()
  to_unit_id!: string;

  @Type(() => Number)
  @IsNumber({
    allowNaN: false,
    allowInfinity: false,
  })
  qty!: number;
}
