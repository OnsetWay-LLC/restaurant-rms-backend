import {
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
} from 'class-validator';

/*
 * PATCH /transfers/requests/:id/lines/:lineId — draft only.
 * batch_id / from_location_id / notes: null clears.
 */
export class UpdateTransferLineDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4, allowNaN: false, allowInfinity: false })
  qty?: number;

  @IsOptional()
  @IsUUID()
  uom_id?: string;

  @IsOptional()
  @ValidateIf((dto: UpdateTransferLineDto) => dto.batch_id !== null)
  @IsUUID()
  batch_id?: string | null;

  @IsOptional()
  @ValidateIf((dto: UpdateTransferLineDto) => dto.from_location_id !== null)
  @IsUUID()
  from_location_id?: string | null;

  @IsOptional()
  @ValidateIf((dto: UpdateTransferLineDto) => dto.notes !== null)
  @IsString()
  @MaxLength(500)
  notes?: string | null;
}
