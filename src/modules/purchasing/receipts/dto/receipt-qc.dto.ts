import { Type } from 'class-transformer';
import {
  IsArray,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

/* one line the inspector reclassifies between accepted and rejected */
export class InspectLineDto {
  @IsUUID()
  line_id!: string;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  qty_received!: number;

  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  @Min(0)
  qty_rejected!: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  reject_reason_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reject_reason?: string;
}

/*
 * FR-PUR-009 — POST /purchasing/goods-receipts/:id/inspect
 * The inspector may move quantity between accepted and rejected (the
 * total of a line cannot change) and records who inspected and when.
 */
export class InspectReceiptDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => InspectLineDto)
  lines?: InspectLineDto[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

/* FR-PUR-008 — POST /purchasing/goods-receipts/:id/approve-over-receipt */
export class ApproveOverReceiptDto {
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;
}
