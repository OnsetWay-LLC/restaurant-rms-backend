import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import { VARIANCE_TYPES } from '../transfers.types';
import type { VarianceType } from '../transfers.types';

export class TransferVarianceLineDto {
  @IsUUID()
  line_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  qty!: number;

  @IsIn([...VARIANCE_TYPES])
  variance_type!: VarianceType;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  notes?: string;
}

/*
 * FR-TRF-014 — POST /transfers/requests/:id/variances: classified
 * in-transit loss, written off (waste) from the in-transit warehouse.
 */
export class TransferVarianceDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => TransferVarianceLineDto)
  lines!: TransferVarianceLineDto[];
}
