import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/*
 * PATCH /inventory/warehouses/:id/rules — only the sent fields change;
 * null clears temp_min / temp_max / max_capacity.
 */
export class UpdateWarehouseRulesDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-99)
  @Max(99)
  temp_min?: number | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-99)
  @Max(99)
  temp_max?: number | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  max_capacity?: number | null;

  @IsOptional()
  @IsUUID()
  capacity_unit_id?: string | null;

  @IsOptional()
  @IsIn(['off', 'warn', 'strict'])
  allowed_items_mode?: 'off' | 'warn' | 'strict';

  @IsOptional()
  @IsBoolean()
  allow_negative_stock?: boolean;
}

export class ReplaceAllowedItemsDto {
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(2000)
  @IsUUID('all', { each: true })
  item_ids!: string[];
}

export class CreateAccessGrantDto {
  @IsUUID()
  user_id!: string;

  @IsOptional()
  @IsIn(['view', 'operate'])
  access_level?: 'view' | 'operate';

  @IsOptional()
  @IsDateString()
  expires_at?: string;
}

export class CreateReservationDto {
  @IsUUID()
  item_id!: string;

  @IsUUID()
  warehouse_id!: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  qty!: number;

  /* unit of qty; omit = the item base unit */
  @IsOptional()
  @IsUUID()
  uom_id?: string;

  /* who asked for it: production_order, manual, ... */
  @IsString()
  @MaxLength(40)
  source_type!: string;

  @IsOptional()
  @IsUUID()
  source_ref_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsDateString()
  expires_at?: string;
}

export class ReservationQtyDto {
  /* omit = everything that is still held */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  qty?: number;
}

export class ListReservationsQueryDto {
  @IsOptional()
  @IsUUID()
  item_id?: string;

  @IsOptional()
  @IsUUID()
  warehouse_id?: string;

  @IsOptional()
  @IsIn(['active', 'consumed', 'released', 'expired'])
  status?: 'active' | 'consumed' | 'released' | 'expired';

  @IsOptional()
  @IsString()
  @MaxLength(40)
  source_type?: string;

  @IsOptional()
  @IsUUID()
  source_ref_id?: string;
}

export class AvailableToPromiseQueryDto {
  @IsUUID()
  item_id!: string;

  @IsOptional()
  @IsUUID()
  warehouse_id?: string;
}
