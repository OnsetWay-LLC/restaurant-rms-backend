import {
  ArrayUnique,
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsUUID,
} from 'class-validator';

import { Type } from 'class-transformer';

export class CreateItemUnitLinkDto {
  @IsUUID()
  unit_id!: string;

  /*
   * Simple alternative:
   * factor_to_base directly.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({
    allowNaN: false,
    allowInfinity: false,
  })
  factor_to_base?: number;

  /*
   * Compound hierarchy:
   * parent + factor_to_parent.
   */
  @IsOptional()
  @IsUUID()
  parent_item_unit_id?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({
    allowNaN: false,
    allowInfinity: false,
  })
  factor_to_parent?: number;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(['alternate', 'purchase', 'issue', 'sale'], {
    each: true,
  })
  roles?: Array<'alternate' | 'purchase' | 'issue' | 'sale'>;
}
