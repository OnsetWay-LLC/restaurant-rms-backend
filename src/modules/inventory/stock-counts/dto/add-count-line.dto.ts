import { IsNumber, IsOptional, IsUUID } from 'class-validator';

/*
 * POST /inventory/stock-counts/:id/lines — stock found that the books
 * do not show (expected 0).
 */
export class AddCountLineDto {
  @IsUUID()
  item_id!: string;

  @IsUUID()
  location_id!: string;

  @IsOptional()
  @IsUUID()
  batch_id?: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  counted_qty!: number;
}
