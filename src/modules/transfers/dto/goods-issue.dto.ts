import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import { ShipmentDto } from './shipment.dto';

export class GoodsIssueLineDto {
  @IsUUID()
  line_id!: string;

  /*
   * Base unit. Less than requested → short_reason is required.
   */
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  qty!: number;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  short_reason?: string;
}

/*
 * FR-TRF-007 / 008 — POST /transfers/requests/:id/goods-issue.
 * Lines not sent are issued in full.
 */
export class GoodsIssueDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => GoodsIssueLineDto)
  lines?: GoodsIssueLineDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => ShipmentDto)
  shipment?: ShipmentDto;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  notes?: string;
}
