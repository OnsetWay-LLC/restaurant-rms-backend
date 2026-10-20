import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { SALES_CHANNELS } from '../menu-config.types';
import type { SalesChannel } from '../menu-config.types';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export class PriceDto {
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(10000000)
  price!: number;
}

export class BranchPriceDto {
  @IsIn(SALES_CHANNELS)
  channel!: SalesChannel;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(10000000)
  price!: number;
}

export class EffectivePriceQueryDto {
  @IsUUID()
  branch_id!: string;

  @IsIn(SALES_CHANNELS)
  channel!: SalesChannel;
}

export class TaxGroupDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  tax_group_code!: string;
}

export class AvailabilityWindowDto {
  /*
   * 0 = Sunday … 6 = Saturday.
   */
  @IsInt()
  @Min(0)
  @Max(6)
  day_of_week!: number;

  @Matches(TIME, { message: 'start_time must be HH:MM' })
  start_time!: string;

  @Matches(TIME, { message: 'end_time must be HH:MM' })
  end_time!: string;

  @IsOptional()
  @IsBoolean()
  crosses_midnight?: boolean;
}

export class AvailabilityScheduleDto {
  /*
   * Empty = available all the time.
   */
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => AvailabilityWindowDto)
  windows!: AvailabilityWindowDto[];
}

export class BranchQueryDto {
  @IsUUID()
  branch_id!: string;
}

/*
 * 2.6 — no branch_id = the general schedule.
 */
export class ScheduleQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;
}

export class CurrencyPriceDto {
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(10000000)
  price!: number;
}

export class SuspendItemDto {
  @IsUUID()
  branch_id!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;

  @IsOptional()
  @IsDateString()
  auto_reset_at?: string;
}

export class ListSuspensionsQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  item_id?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  include_ended?: 'true' | 'false';
}
