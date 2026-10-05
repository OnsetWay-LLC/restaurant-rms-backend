import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsNumber,
  IsUUID,
  ValidateNested,
} from 'class-validator';

export class BulkCountLineDto {
  @IsUUID()
  line_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  counted_qty!: number;
}

/*
 * PATCH /inventory/stock-counts/:id/lines — several lines at once.
 */
export class BulkUpdateCountLinesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => BulkCountLineDto)
  lines!: BulkCountLineDto[];
}
