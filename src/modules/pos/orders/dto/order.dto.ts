import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

import { BuilderSelectionDto } from '../../../menu/dto/builder.dto';
import { MealSelectionDto } from '../../../menu/dto/meal.dto';
import { ORDER_TYPES } from '../orders.types';

export class CreateOrderDto {
  /* the terminal the cashier works on; its open shift and cash session are used */
  @IsUUID()
  terminal_id!: string;

  @IsIn(ORDER_TYPES)
  order_type!: (typeof ORDER_TYPES)[number];

  @IsOptional()
  @IsUUID()
  table_id?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  guests?: number;

  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  /* A1: lets an offline-first client retry without creating a second order */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  client_generated_id?: string;

  /*
   * X1_REMAINING: the table is held by a booked reservation (glue setting
   * pos_table_hold_mode confirm / block): repeat the call with true to open it
   * anyway (block also needs pos.table_hold.override).
   */
  @IsOptional()
  @IsBoolean()
  acknowledge_table_hold?: boolean;

  /* X1_REMAINING: this order seats that booked reservation (needs table_id) */
  @IsOptional()
  @IsUUID()
  reservation_id?: string;
}

export class UpdateOrderDto {
  @IsOptional()
  @IsUUID()
  customer_id?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  guests?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class SelectedModifierDto {
  @IsUUID()
  group_id!: string;

  @IsUUID()
  option_id!: string;
}

export class AddLineDto {
  /* a meal line has combo_id instead of item_id */
  @ValidateIf((o: AddLineDto) => o.combo_id === undefined)
  @IsUUID()
  item_id!: string;

  /* E8: a meal (combo v2) - quantity is then a whole number of meals */
  @IsOptional()
  @IsUUID()
  combo_id?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => MealSelectionDto)
  combo?: MealSelectionDto;

  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(9999)
  quantity!: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => SelectedModifierDto)
  modifiers?: SelectedModifierDto[];

  /* only for open-price items */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(99999999)
  open_price?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(9)
  course?: number;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;

  /* N1_PAY: weighed items - the reading from GET devices/scales/:id/weigh */
  @IsOptional()
  @IsUUID()
  scale_reading_id?: string;

  /* E3: the picks of a build-your-order item (null / missing = a normal line) */
  @IsOptional()
  @ValidateNested()
  @Type(() => BuilderSelectionDto)
  builder?: BuilderSelectionDto | null;
}

export class UpdateLineDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(9999)
  quantity?: number;

  /* N1_PAY: a weighed item's quantity change needs a new scale reading */
  @IsOptional()
  @IsUUID()
  scale_reading_id?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(9)
  course?: number;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;
}

export class RemoveLineDto {
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason?: string;
}

export class ListOrdersQueryDto {
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  status?: string;

  @IsOptional()
  @IsUUID()
  table_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  business_date?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class ParkOrderDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
