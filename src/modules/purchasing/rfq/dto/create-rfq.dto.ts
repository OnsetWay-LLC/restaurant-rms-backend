import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class RfqLineDto {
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

/*
 * POST /purchasing/rfqs — a DRAFT request for quotation to the invited
 * suppliers. The branch follows the receiving warehouse.
 */
export class CreateRfqDto {
  @IsUUID()
  warehouse_id!: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'deadline must be YYYY-MM-DD' })
  deadline?: string;

  @IsOptional()
  @IsUUID()
  source_request_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(30)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  supplier_ids!: string[];

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(300)
  @ValidateNested({ each: true })
  @Type(() => RfqLineDto)
  lines!: RfqLineDto[];
}
