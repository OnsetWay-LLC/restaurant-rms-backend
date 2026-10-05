import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import { TransferLineDto } from './transfer-line.dto';

/*
 * FR-TRF-001 — POST /transfers/requests (draft).
 */
export class CreateTransferDto {
  @IsUUID()
  source_warehouse_id!: string;

  @IsUUID()
  destination_warehouse_id!: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => TransferLineDto)
  lines?: TransferLineDto[];
}
