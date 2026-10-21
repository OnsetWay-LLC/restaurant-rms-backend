import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

import { VEHICLE_TYPES } from '../drivers.types';
import type { Availability, VehicleType } from '../drivers.types';

/*
 * FR-DLV-003 — POST /delivery/drivers
 */
export class CreateDriverDto {
  /* optional link to an employee (decision 2026-10-21) */
  @IsOptional()
  @IsUUID()
  employee_id?: string;

  /* defaults to the employee name when employee_id is sent */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @IsString()
  @MaxLength(30)
  phone!: string;

  @IsOptional()
  @IsIn(VEHICLE_TYPES)
  vehicle_type?: VehicleType;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  vehicle_plate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  license_no?: string;

  @IsOptional()
  @IsDateString()
  license_expiry?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  max_concurrent_orders?: number;

  /* the branches the driver works for (at least one) */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  branch_ids!: string[];

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

export class UpdateDriverDto {
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsUUID()
  employee_id?: string | null;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @IsIn(VEHICLE_TYPES)
  vehicle_type?: VehicleType;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(30)
  vehicle_plate?: string | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(50)
  license_no?: string | null;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsDateString()
  license_expiry?: string | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  max_concurrent_orders?: number;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  branch_ids?: string[];

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsString()
  @MaxLength(2000)
  notes?: string | null;
}

export class ListDriversQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsIn(['off_shift', 'available', 'on_delivery', 'on_break', 'suspended'])
  availability_status?: Availability;

  /* active (default) | archived | all */
  @IsOptional()
  @IsIn(['active', 'archived', 'all'])
  status?: 'active' | 'archived' | 'all';

  @IsOptional()
  @IsIn(['true', 'false'])
  license_expired?: 'true' | 'false';

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class StartShiftDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;
}

export class CloseShiftDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;
}

/*
 * on_delivery is set by dispatch (with the POS), never by hand.
 */
export class AvailabilityDto {
  @IsIn(['available', 'on_break', 'suspended', 'off_shift'])
  availability_status!: Exclude<Availability, 'on_delivery'>;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class ListShiftsQueryDto {
  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;
}
