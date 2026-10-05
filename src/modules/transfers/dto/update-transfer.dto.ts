import {
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
} from 'class-validator';

/*
 * PATCH /transfers/requests/:id — draft only. notes: null clears.
 */
export class UpdateTransferDto {
  @IsOptional()
  @IsUUID()
  source_warehouse_id?: string;

  @IsOptional()
  @IsUUID()
  destination_warehouse_id?: string;

  @IsOptional()
  @ValidateIf((dto: UpdateTransferDto) => dto.notes !== null)
  @IsString()
  @MaxLength(500)
  notes?: string | null;
}
