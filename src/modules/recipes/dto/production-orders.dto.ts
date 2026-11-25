import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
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

export class CreateProductionOrderDto {
  @IsUUID()
  recipe_id!: string;

  @IsUUID()
  warehouse_id!: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(100000000)
  planned_qty!: number;

  @IsOptional()
  @IsIn(['kitchen', 'central_kitchen'])
  source_type?: 'kitchen' | 'central_kitchen';

  @IsOptional()
  @IsString()
  @MaxLength(60)
  station?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class ListProductionOrdersQueryDto {
  @IsOptional()
  @IsIn(['planned', 'in_progress', 'closed', 'cancelled'])
  status?: string;

  @IsOptional()
  @IsUUID()
  recipe_id?: string;

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  from?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/* X1_REMAINING (BR-PRD-02): one batch the cook took by hand (base quantity of the ingredient) */
export class PickBatchDto {
  @IsUUID()
  batch_id!: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  qty!: number;
}

export class PickLineDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  picked_qty?: number;

  /* the cook who really picked (BR-PRD-12); defaults to the caller */
  @IsOptional()
  @IsUUID()
  picked_by?: string;

  /*
   * Q2 - the PIN (4-8 digits) of picked_by. Required when picked_by is not
   * the signed-in user, and for the signed-in user too unless the setting
   * require_pick_pin is off.
   */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  pin?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  override_note?: string;

  /*
   * X1_REMAINING (BR-PRD-02): batches chosen BY HAND instead of the FEFO / FIFO
   * suggestion. Needs prd.pick.override. A choice that differs from the
   * suggestion also needs confirm_deviation=true and an override_note (3+
   * characters). The batches must belong to the ingredient and have the stock
   * in the order warehouse; blocked batches are refused; an expired batch only
   * with allow_expired=true. What the batches do not cover is taken by the
   * pick strategy at commit. Send an empty array to go back to the suggestion.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => PickBatchDto)
  batches?: PickBatchDto[];

  @IsOptional()
  @IsBoolean()
  confirm_deviation?: boolean;

  @IsOptional()
  @IsBoolean()
  allow_expired?: boolean;
}

export class CommitProductionOrderDto {
  /* actual output in the recipe yield unit */
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(100000000)
  actual_qty!: number;

  @IsDateString({ strict: true })
  expiry_date!: string;

  @IsOptional()
  @IsUUID()
  location_id?: string;

  /* commit although the pick list is not complete (needs a note) */
  @IsOptional()
  @IsBoolean()
  allow_unpicked?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class SpoilageDto {
  @IsUUID()
  reason_id!: string;

  /* a batch consumed by this order (mandatory for material_defect) */
  @IsOptional()
  @IsUUID()
  batch_id?: string;

  @IsOptional()
  @IsUUID()
  inventory_item_id?: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  qty!: number;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;
}

export class CloseProductionOrderDto {
  @IsOptional()
  @IsUUID()
  reason_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  variance_note?: string;
}

export class ReasonBodyDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class LinkTransferDto {
  @IsUUID()
  transfer_id!: string;
}

export class CreateReworkDto {
  @IsOptional()
  @IsUUID()
  order_id?: string;

  @IsUUID()
  warehouse_id!: string;

  @IsUUID()
  source_item_id!: string;

  @IsUUID()
  target_item_id!: string;

  /* base units */
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  source_qty!: number;

  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  target_qty!: number;

  @IsDateString({ strict: true })
  expiry_date!: string;

  @IsOptional()
  @IsUUID()
  location_id?: string;

  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

export class DecideReworkDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class UpsertToleranceDto {
  @IsIn(['recipe', 'category', 'branch', 'tenant'])
  scope_type!: 'recipe' | 'category' | 'branch' | 'tenant';

  /* recipe id or branch id */
  @IsOptional()
  @IsUUID()
  scope_ref?: string;

  /* category: the recipe type (e.g. prep) */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  category_key?: string;

  /* 0 or more (no upper limit) */
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(1000000)
  tolerance_pct!: number;
}

export class UpsertReasonDto {
  @IsString()
  @MaxLength(40)
  code!: string;

  @IsString()
  @MaxLength(150)
  name_ar!: string;

  @IsString()
  @MaxLength(150)
  name_en!: string;

  @IsIn([
    'material_defect',
    'operator_error',
    'measurement',
    'equipment',
    'other',
  ])
  category!: string;

  @IsOptional()
  @IsIn(['waste_expense', 'inventory_adjustment', 'staff_meals'])
  gl_mapping_key?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class UpdateProductionSettingsDto {
  /* omitted = the restaurant row */
  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  rework_approval_threshold?: number;

  /* Q2 - fefo (default) | fifo; null = inherit / default */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsIn(['fefo', 'fifo'])
  pick_strategy?: 'fefo' | 'fifo' | null;

  /* Q2 - tolerance in %, 0 or more; null = back to the system default (5) */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(1000000)
  default_tolerance_pct?: number | null;

  /* Q2 - PIN confirmation of the signed-in picker; null = default (true) */
  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @IsBoolean()
  require_pick_pin?: boolean | null;
}

export class YieldTrendQueryDto {
  @IsOptional()
  @IsIn(['recipe', 'chef', 'station'])
  group_by?: 'recipe' | 'chef' | 'station';

  @IsOptional()
  @IsIn(['day', 'week', 'month'])
  period?: 'day' | 'week' | 'month';

  @IsOptional()
  @IsUUID()
  branch_id?: string;

  @IsOptional()
  @IsUUID()
  recipe_id?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  from?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  to?: string;
}
