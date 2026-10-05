import {
  IsDateString,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

/*
 * FR-TRF-009 — transport data (every field optional; null clears).
 */
export class ShipmentDto {
  @IsOptional()
  @ValidateIf((dto: ShipmentDto) => dto.carrier_name !== null)
  @IsString()
  @MaxLength(150)
  carrier_name?: string | null;

  @IsOptional()
  @ValidateIf((dto: ShipmentDto) => dto.vehicle_no !== null)
  @IsString()
  @MaxLength(50)
  vehicle_no?: string | null;

  @IsOptional()
  @ValidateIf((dto: ShipmentDto) => dto.driver_name !== null)
  @IsString()
  @MaxLength(150)
  driver_name?: string | null;

  @IsOptional()
  @ValidateIf((dto: ShipmentDto) => dto.driver_phone !== null)
  @IsString()
  @MaxLength(30)
  driver_phone?: string | null;

  @IsOptional()
  @ValidateIf((dto: ShipmentDto) => dto.tracking_ref !== null)
  @IsString()
  @MaxLength(100)
  tracking_ref?: string | null;

  @IsOptional()
  @ValidateIf((dto: ShipmentDto) => dto.expected_arrival_at !== null)
  @IsDateString()
  expected_arrival_at?: string | null;

  @IsOptional()
  @ValidateIf((dto: ShipmentDto) => dto.shipment_notes !== null)
  @IsString()
  @MaxLength(500)
  shipment_notes?: string | null;
}
