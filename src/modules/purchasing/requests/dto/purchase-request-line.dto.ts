import {
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';

export class PurchaseRequestLineDto {
  @IsUUID()
  item_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0.0001)
  qty!: number;

  @IsUUID()
  uom_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
